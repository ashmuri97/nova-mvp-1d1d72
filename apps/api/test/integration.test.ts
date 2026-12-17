import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { server } from '../src/server.js';

let BASE = 'http://127.0.0.1:0';
let token: string;
let projectId: number;
let conversationId: number;

async function api(method: string, path: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth && token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, data };
}

before(async () => {
  await new Promise<void>((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        BASE = `http://127.0.0.1:${addr.port}`;
        resolve();
      } else {
        reject(new Error('Failed to determine server port'));
      }
    });
  });
});

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('health endpoint responds', async () => {
  const { status, data } = await api('GET', '/api/health', undefined, false);
  assert.equal(status, 200);
  assert.equal(data.status, 'ok');
});

test('unauthenticated API access is rejected', async () => {
  const { status } = await api('GET', '/api/projects', undefined, false);
  assert.equal(status, 401);
});

test('register → me → login round-trip', async () => {
  const email = `test-${Date.now()}@nova.test`;
  const reg = await api('POST', '/api/auth/register', { email, password: 'password-123', name: 'Tester' }, false);
  assert.equal(reg.status, 200);
  assert.ok(reg.data.token);
  token = reg.data.token;

  const me = await api('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.email, email);

  const login = await api('POST', '/api/auth/login', { email, password: 'password-123' }, false);
  assert.equal(login.status, 200);

  const bad = await api('POST', '/api/auth/login', { email, password: 'wrong' }, false);
  assert.equal(bad.status, 401);
});

test('project CRUD lifecycle', async () => {
  const created = await api('POST', '/api/projects', { name: 'مشروع الاختبار', description: 'اختبار تكاملي' });
  assert.equal(created.status, 200);
  projectId = created.data.id;
  assert.equal(created.data.name, 'مشروع الاختبار');

  const list = await api('GET', '/api/projects');
  assert.ok(list.data.projects.some((p: { id: number }) => p.id === projectId));

  const patched = await api('PATCH', `/api/projects/${projectId}`, { description: 'وصف محدث' });
  assert.equal(patched.data.description, 'وصف محدث');

  const other = await api('GET', '/api/projects/999999');
  assert.equal(other.status, 404);
});

test('project memory: add, list, update, delete', async () => {
  const added = await api('POST', `/api/projects/${projectId}/memory`, { kind: 'decision', key: 'التقنية', value: 'TypeScript' });
  assert.equal(added.status, 200);

  const upsert = await api('POST', `/api/projects/${projectId}/memory`, { kind: 'decision', key: 'التقنية', value: 'TypeScript + SQLite' });
  assert.equal(upsert.status, 200);

  const list = await api('GET', `/api/projects/${projectId}/memory`);
  const entry = list.data.memory.find((m: { key: string }) => m.key === 'التقنية');
  assert.ok(entry);
  assert.equal(entry.value, 'TypeScript + SQLite');

  const del = await api('DELETE', `/api/projects/${projectId}/memory/${entry.id}`);
  assert.equal(del.status, 200);
});

test('file upload extracts text and feeds analysis', async () => {
  const content = Buffer.from('اسم المشروع منصة نور. الميزانية خمسون ألف ريال. مدة التنفيذ شهران.', 'utf8').toString('base64');
  const up = await api('POST', `/api/projects/${projectId}/files`, { name: 'brief.txt', mime: 'text/plain', contentBase64: content });
  assert.equal(up.status, 200);
  assert.equal(up.data.textExtracted, true);

  const list = await api('GET', `/api/projects/${projectId}/files`);
  assert.equal(list.data.files.length, 1);
});

test('chat executes the full orchestrator pipeline with plan and validation', async () => {
  const res = await api('POST', `/api/projects/${projectId}/chat`, { message: 'لخص لي معلومات الملف المرفق في نقاط' });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(res.data.plan);
  assert.equal(res.data.plan.language, 'ar');
  assert.ok(res.data.plan.steps.length >= 4);
  assert.equal(res.data.validation.passed, true);
  assert.ok(res.data.completion.text.length > 0);
  assert.ok(res.data.plan.contextSources.length > 0, 'uploaded file must appear as context source');
  conversationId = res.data.conversationId;

  const conv = await api('GET', `/api/conversations/${conversationId}`);
  assert.equal(conv.status, 200);
  assert.equal(conv.data.messages.length, 2);
  assert.equal(conv.data.messages[0].role, 'user');
  assert.equal(conv.data.messages[1].role, 'assistant');
  assert.ok(conv.data.messages[1].provider);
});

test('quick chat without a project works', async () => {
  const res = await api('POST', '/api/chat', { message: 'وضح لي خطة لإطلاق تطبيق جوال' });
  assert.equal(res.status, 200);
  assert.equal(res.data.plan.taskKind, 'planning');
});

test('usage summary tracks calls and cost', async () => {
  const res = await api('GET', '/api/usage/summary');
  assert.equal(res.status, 200);
  assert.ok(res.data.byProvider.length >= 1);
  assert.equal(res.data.byProvider[0].provider, 'nova-local');
});

test('conversation listing per project', async () => {
  const res = await api('GET', `/api/projects/${projectId}/conversations`);
  assert.equal(res.status, 200);
  assert.ok(res.data.conversations.length >= 1);
});

test('models endpoint exposes the gateway registry', async () => {
  const res = await api('GET', '/api/models');
  assert.equal(res.status, 200);
  const ids = res.data.models.map((m: { id: string }) => m.id);
  assert.ok(ids.includes('nova-local-economy-1'));
});

test('project deletion cascades', async () => {
  const del = await api('DELETE', `/api/projects/${projectId}`);
  assert.equal(del.status, 200);
  const get = await api('GET', `/api/projects/${projectId}`);
  assert.equal(get.status, 404);
});

test('serving the web client index', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  const html = await res.text();
  assert.match(html, /NOVA AI STUDIO/);
});

test('unknown API route returns 404 JSON', async () => {
  const res = await fetch(`${BASE}/api/nonexistent`);
  assert.equal(res.status, 404);
  const data = (await res.json()) as { error?: string };
  assert.equal(data.error, 'Not found');
});

test('path traversal in static serving is blocked', async () => {
  const res = await fetch(`${BASE}/../etc/passwd`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /NOVA AI STUDIO/, 'traversal attempt must fall back to index.html, not leak files');
});
