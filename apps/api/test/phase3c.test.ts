import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import { createLocalModel, runLocalEngine } from '../src/gateway/local-engine.js';
import { createOpenAiCompatibleModel } from '../src/gateway/openai-adapter.js';
import { CompletionRequest, CompletionResult, ModelInfo, TaskKind, ToolCall } from '../src/gateway/types.js';
import { PROJECT_TOOL_NAMES, executeProjectTool, projectToolDefinitions } from '../src/tools/tools.js';
import { MAX_TOOL_ROUNDS, Orchestrator } from '../src/orchestrator/orchestrator.js';

let tmpCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-phase3c-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

function makeModel(
  id: string,
  quality: number,
  impl: (req: CompletionRequest) => Promise<CompletionResult>
): ModelInfo {
  return {
    id, displayName: id, capabilities: ['simple_qa', 'analysis', 'writing', 'planning', 'data', 'file_analysis', 'education'] as TaskKind[],
    quality, speed: 7, costPer1kIn: 1, costPer1kOut: 1, languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: impl,
  };
}

function toolCall(id: string, name: string, args: unknown): ToolCall {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

async function seededProject(db: ReturnType<typeof freshDb>, email: string) {
  const user = await registerUser(db, email, 'password123', 'T');
  const project = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'مشروع الأدوات');
  const projectId = Number(project.lastInsertRowid);
  db.prepare(`INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, 'notes.txt', 'text/plain', ?, ?)`)
    .run(projectId, user.id, 120, 'خطة إطلاق المنتج في الربع الأول من العام مع مراحل واضحة ومؤشرات قياس.');
  db.prepare(`INSERT INTO project_memory (project_id, kind, key, value) VALUES (?, 'decision', 'اللغة', 'العربية أولاً في كل المخرجات')`)
    .run(projectId);
  const fileRow = db.prepare('SELECT id FROM files WHERE project_id = ?').get(projectId) as { id: number };
  return { user, projectId, fileId: fileRow.id };
}

const AR_ANSWER = 'خلاصة الملف:\n- خطة إطلاق المنتج في الربع الأول\n- مراحل واضحة ومؤشرات قياس\n' + 'وهذا شرح عربي إضافي يوضح النقاط ويوسع الإجابة بما يخدم الهدف المطلوب. '.repeat(3);

// ---------- tool definitions & execution ----------

test('project tool definitions expose four tools with OpenAI-compatible shape', () => {
  const defs = projectToolDefinitions();
  assert.deepEqual(PROJECT_TOOL_NAMES, ['search_knowledge', 'list_memory', 'list_files', 'read_file']);
  assert.equal(defs.length, 4);
  for (const d of defs) {
    assert.equal(d.type, 'function');
    assert.ok(d.function.name && d.function.description);
    assert.equal(typeof d.function.parameters, 'object');
  }
});

test('executeProjectTool runs search/memory/files/read against the scoped project', async () => {
  const db = freshDb();
  const { user, projectId, fileId } = await seededProject(db, 'tools-exec@example.com');
  const other = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'مشروع آخر');
  const otherId = Number(other.lastInsertRowid);

  const search = await executeProjectTool(db, projectId, 'search_knowledge', { query: 'المنتج' });
  assert.equal(search.ok, true);
  assert.ok((search.result as { hits: unknown[] }).hits.length >= 1, 'the seeded file matches the query');

  const memory = await executeProjectTool(db, projectId, 'list_memory', {});
  assert.equal(memory.ok, true);
  assert.equal((memory.result as { entries: Array<{ key: string }> }).entries.length, 1);

  const files = await executeProjectTool(db, projectId, 'list_files', undefined);
  assert.equal(files.ok, true);
  assert.equal((files.result as { files: Array<{ name: string }> }).files[0].name, 'notes.txt');

  const read = await executeProjectTool(db, projectId, 'read_file', { fileId });
  assert.equal(read.ok, true);
  assert.match((read.result as { text: string }).text, /الربع الأول/);

  // Ownership: the same file id is invisible from another project.
  const wrongProject = await executeProjectTool(db, otherId, 'read_file', { fileId });
  assert.equal(wrongProject.ok, false);
  assert.match(wrongProject.error!, /غير موجود/);

  // No project context at all.
  const noProject = await executeProjectTool(db, undefined, 'list_files', {});
  assert.equal(noProject.ok, false);

  // Validation: unknown tool, bad args.
  assert.equal((await executeProjectTool(db, projectId, 'delete_everything', {})).ok, false, 'unknown tools are refused');
  assert.equal((await executeProjectTool(db, projectId, 'search_knowledge', { query: 42 })).ok, false, 'non-string query is refused');
  assert.equal((await executeProjectTool(db, projectId, 'list_files', ['nope'])).ok, false, 'array args are refused');
});

// ---------- gateway transport (openai adapter) ----------

test('openai adapter maps tool messages to the wire format and parses tool_calls', async () => {
  const realFetch = globalThis.fetch;
  const calls: Array<{ path: string; body: any }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ path: String(input), body: init?.body ? JSON.parse(init.body) : undefined });
    if (String(input).endsWith('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        choices: [{ message: { content: '', tool_calls: [toolCall('call_9', 'search_knowledge', { query: 'x' })] } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    } as any;
  }) as typeof fetch;
  try {
    const model = createOpenAiCompatibleModel({
      providerId: 'stub', modelId: 'stub-model', displayName: 'Stub',
      quality: 8, speed: 8, costPer1kIn: 0.1, costPer1kOut: 0.2,
      baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'stub-key',
    });
    const result = await model.complete({
      messages: [
        { role: 'user', content: 'ابحث' },
        { role: 'assistant', content: '', toolCalls: [toolCall('call_1', 'read_file', {})] },
        { role: 'tool', name: 'read_file', toolCallId: 'call_1', content: '{"ok":true}' },
      ],
      taskKind: 'file_analysis', language: 'ar',
      tools: projectToolDefinitions(),
    });

    // Empty text with tool_calls is a valid completion, not an error.
    assert.equal(result.text, '');
    assert.equal(result.toolCalls?.[0].id, 'call_9');
    assert.equal(result.toolCalls?.[0].function.name, 'search_knowledge');

    const body = calls.find((c) => c.path.endsWith('/chat/completions'))!.body;
    assert.ok(Array.isArray(body.tools) && body.tools.length === 4, 'tools ride the request body');
    const wireTool = body.messages.find((m: any) => m.role === 'tool');
    assert.equal(wireTool.tool_call_id, 'call_1');
    assert.equal(wireTool.name, 'read_file');
    const wireAssistant = body.messages.find((m: any) => m.role === 'assistant');
    assert.ok(Array.isArray(wireAssistant.tool_calls) && wireAssistant.tool_calls.length === 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the local engine never emits tool calls and ignores offered tools', () => {
  const result = runLocalEngine({
    messages: [{ role: 'user', content: 'اشرح لي الموضوع' }],
    taskKind: 'simple_qa', language: 'ar',
    tools: projectToolDefinitions(),
  });
  assert.equal(result.toolCalls, undefined);
  assert.ok(result.text.length > 0);
});

// ---------- orchestrator tool loop ----------

test('orchestrator executes model-requested tools and feeds results back', async () => {
  const db = freshDb();
  const { user, projectId, fileId } = await seededProject(db, 'loop-user@example.com');
  const seenRequests: CompletionRequest[] = [];
  let call = 0;
  const toolUser = makeModel('tool-user', 9, async () => {
    call++;
    if (call === 1) {
      return { text: '', provider: 'fake', model: 'tool-user', tokensIn: 1, tokensOut: 1, costCredits: 0.01, latencyMs: 1, toolCalls: [toolCall('call_1', 'read_file', { fileId })] };
    }
    return { text: AR_ANSWER, provider: 'fake', model: 'tool-user', tokensIn: 1, tokensOut: 1, costCredits: 0.01, latencyMs: 1 };
  });
  const tracking: ModelInfo = {
    ...toolUser,
    complete: async (req) => { seenRequests.push(req); return toolUser.complete(req); },
  };
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(tracking);
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'لخص الملف المرفق في المشروع', projectId, useTools: true });
  assert.equal(r.plan.tools.length, 4, 'the plan lists the offered tools');
  assert.equal(r.completion.model, 'tool-user');
  assert.equal(r.toolUsage?.length, 1);
  assert.equal(r.toolUsage![0].ok, true);
  assert.equal(r.validation.passed, true, 'the final Arabic answer validates');

  // Round 2 received the assistant echo + the tool result message.
  assert.equal(seenRequests.length, 2);
  const round2 = seenRequests[1].messages;
  const echo = round2.find((m) => m.role === 'assistant' && m.toolCalls?.length);
  assert.ok(echo, 'the assistant echo with tool_calls is sent back');
  const toolMsg = round2.find((m) => m.role === 'tool');
  assert.ok(toolMsg, 'the tool result message is present');
  assert.equal(toolMsg.toolCallId, 'call_1');
  assert.match(toolMsg.content, /الربع الأول/, 'the tool result content carries the file text');
});

test('the tool loop stops at MAX_TOOL_ROUNDS and warns about unexecuted calls', async () => {
  const db = freshDb();
  const { user, projectId } = await seededProject(db, 'loop-cap@example.com');
  const greedy = makeModel('greedy', 9, async () => ({
    text: '', provider: 'fake', model: 'greedy', tokensIn: 1, tokensOut: 1, costCredits: 0.01, latencyMs: 1,
    toolCalls: [toolCall('call_x', 'search_knowledge', { query: 'خطة' })],
  }));
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(greedy);
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'لخص الملف المرفق في المشروع', projectId, useTools: true });
  assert.equal(r.toolUsage?.length, MAX_TOOL_ROUNDS - 1, 'tools execute in every round except the last');
  assert.ok(r.completion.toolCalls && r.completion.toolCalls.length > 0, 'the capped round still requests calls');
  assert.ok(r.validation.warnings.some((w) => w.includes('حدها الأقصى')), 'the cap produces a warning');
});

test('failed tool executions are reported to the model and in toolUsage', async () => {
  const db = freshDb();
  const { user, projectId } = await seededProject(db, 'loop-fail@example.com');
  let call = 0;
  const curious = makeModel('curious', 9, async () => {
    call++;
    if (call === 1) {
      return { text: '', provider: 'fake', model: 'curious', tokensIn: 1, tokensOut: 1, costCredits: 0.01, latencyMs: 1, toolCalls: [toolCall('call_1', 'delete_everything', {})] };
    }
    return { text: AR_ANSWER, provider: 'fake', model: 'curious', tokensIn: 1, tokensOut: 1, costCredits: 0.01, latencyMs: 1 };
  });
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(curious);
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'لخص الملف المرفق في المشروع', projectId, useTools: true });
  assert.equal(r.toolUsage?.length, 1);
  assert.equal(r.toolUsage![0].ok, false);
  assert.match(r.toolUsage![0].error!, /غير معروفة/);
  assert.equal(r.completion.model, 'curious', 'the model still finishes after a refused call');
});

test('useTools without a project offers no tools; the local engine warns it cannot call them', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'no-project@example.com', 'password123', 'T');
  const gw = new ModelGateway();
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع بالتفصيل', useTools: true });
  assert.equal(r.plan.tools.length, 0, 'no project → no tools offered');
  assert.equal(r.toolUsage, undefined);

  const seeded = await seededProject(db, 'local-warn@example.com');
  const r2 = await orchestrator.run(seeded.user.id, { goal: 'لخص الملف المرفق في المشروع', projectId: seeded.projectId, useTools: true });
  assert.equal(r2.plan.tools.length, 4);
  assert.equal(r2.completion.model, 'nova-local-economy-1');
  assert.ok(r2.validation.warnings.some((w) => w.includes('بدون أدوات')), 'the local engine path warns about tools');
});

// ---------- HTTP layer (isolated deployment) ----------

// Stub OpenAI-compatible provider: /models answers, chat completions return an
// empty model list so every chat call fails and falls back to the local engine.
const stubProvider = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: [] }));
});
await new Promise<void>((resolve) => stubProvider.listen(0, '127.0.0.1', () => resolve()));
const stubPort = (stubProvider.address() as AddressInfo).port;
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-key';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-p3c-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubProvider.close(() => resolve()));
});

test('project chat accepts useTools over HTTP and rejects invalid values', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'http-tools@example.com', password: 'password-123', name: 'T' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const project = await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'مشروع الأدوات' }) });
  const projectData = (await project.json()) as { id: number };
  await fetch(`${base}/api/projects/${projectData.id}/files`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ name: 'notes.txt', mime: 'text/plain', contentBase64: Buffer.from('خطة إطلاق المنتج في الربع الأول').toString('base64') }),
  });

  const chat = await fetch(`${base}/api/projects/${projectData.id}/chat`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ message: 'لخص الملف المرفق في المشروع', useTools: true }),
  });
  assert.equal(chat.status, 200);
  const chatData = (await chat.json()) as {
    plan: { tools: string[] };
    completion: { model: string };
    validation: { warnings: string[] };
  };
  assert.equal(chatData.plan.tools.length, 4, 'the plan lists the tools over HTTP');
  assert.equal(chatData.completion.model, 'nova-local-economy-1', 'stub provider fails → local fallback');
  assert.ok(chatData.validation.warnings.some((w) => w.includes('بدون أدوات')), 'the honest local-engine warning appears');

  const bad = await fetch(`${base}/api/projects/${projectData.id}/chat`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ message: 'hi', useTools: 'yes' }),
  });
  assert.equal(bad.status, 400);
});

test('streaming project chat with useTools delivers one delta and the tools plan on done', async () => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `stream-tools-${Date.now()}@nova.test`, password: 'password-123', name: 'S' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const project = await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'بث الأدوات' }) });
  const projectData = (await project.json()) as { id: number };

  const res = await fetch(`${base}/api/projects/${projectData.id}/chat/stream`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ message: 'لخص الملف المرفق في المشروع', useTools: true }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  const events: Array<{ event: string; data: any }> = [];
  for (const block of body.split('\n\n')) {
    const ev = /event: (\w+)/.exec(block);
    const dt = /data: (.+)/.exec(block);
    if (ev && dt) events.push({ event: ev[1], data: JSON.parse(dt[1]) });
  }
  const deltas = events.filter((e) => e.event === 'delta');
  const done = events.find((e) => e.event === 'done');
  assert.ok(done, 'a done event terminates the stream');
  assert.equal(deltas.length, 1, 'the tool loop delivers the final text as one delta');
  assert.equal(done.data.plan.tools.length, 4);
  assert.equal(done.data.completion.model, 'nova-local-economy-1');
});
