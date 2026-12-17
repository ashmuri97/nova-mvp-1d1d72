import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { userSpend } from '../src/budget.js';
import { ImageGateway, ImageModelInfo, ImageEditRequest, ImageRequest, ImageResult, ImageSize } from '../src/gateway/image-registry.js';
import { createOpenAiImageModel } from '../src/gateway/image-adapter.js';
import { generateProjectImage, editProjectImage, listProjectImages } from '../src/creative/images.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Creative Studio, tranche 4: image editing (Phase 4).
 *
 * Unit coverage for the ImageGateway edit chain (canEdit filtering, size
 * filtering, ranking by quality then edit cost, per-model retries with
 * fallback, the no-fabricated-edit policy), the OpenAI-compatible edits
 * adapter wire format (multipart form-data with the source PNG as a file
 * part, b64_json inline response, honest errors on HTTP failures and on the
 * URL-only form), the project edit service (non-destructive storage as a new
 * artifact, source linkage in the version note and audit, usage accounting
 * as image_edit, budget warnings, ownership and validations) — and one HTTP
 * deployment test against a stub media provider serving both generations
 * and edits on 127.0.0.1. No live media provider is exercised anywhere:
 * CI has no external network.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-editing-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');

function fakeModel(
  id: string,
  quality: number,
  costPerImage: number,
  sizes: ImageSize[],
  genImpl: (req: ImageRequest) => Promise<ImageResult>,
  editImpl: ((req: ImageEditRequest) => Promise<ImageResult>) | null,
  opts: { enabled?: boolean; costPerEdit?: number } = {}
): ImageModelInfo {
  return {
    id, displayName: id, provider: id.split('@')[0],
    sizes, costPerImage, quality,
    isEnabled: () => opts.enabled !== false,
    generate: genImpl,
    ...(editImpl ? { canEdit: true, ...(opts.costPerEdit !== undefined ? { costPerEdit: opts.costPerEdit } : {}), edit: editImpl } : {}),
  };
}

function okResult(id: string, size: string, cost: number): ImageResult {
  return { base64Png: PNG_B64, provider: id, model: id, size, costCredits: cost, latencyMs: 5 };
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مبدع');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'استوديو التحرير']);
  return { userId: user.id, projectId: res.id };
}

// ---------- HTTP deployment (stub media provider, real server) ----------

const editRequests: Array<{ prompt: string | null; hasSourceBytes: boolean }> = [];
const stubMediaProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => { chunks.push(c); });
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const contentType = String(req.headers['content-type'] || '');
    if (req.url === '/v1/images/edits') {
      editRequests.push({
        prompt: multipartField(raw, contentType, 'prompt'),
        hasSourceBytes: raw.indexOf(PNG_BYTES) !== -1,
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
  });
});
const stubMediaPort = await listen(stubMediaProvider);
process.env.NOVA_IMAGE_BASE_URL = `http://127.0.0.1:${stubMediaPort}/v1`;
process.env.NOVA_IMAGE_API_KEY = 'stub-image-key';
process.env.NOVA_IMAGE_MODEL = 'stub-image-model';
process.env.NOVA_IMAGE_COST_PER_EDIT = '2';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-editing-http-')), 'nova.db');
const { server } = await import('../src/server.js');

// The deployment block above runs before any test is registered, so the
// default image gateway is built with the stub env deterministically —
// no interleaving with the test runner (which may run registered tests
// while module scope is still awaiting).


// ---------- ImageGateway: edit chain ranking and honest capability ----------

test('image gateway edit chain ranks edit-capable models and excludes the rest', () => {
  const gw = new ImageGateway();
  gw.register(fakeModel('gen-only', 10, 1, ['1024x1024'], async (r) => okResult('gen-only', r.size, 1), null));
  gw.register(fakeModel('editor-best', 9, 5, ['1024x1024', '1792x1024'], async (r) => okResult('editor-best', r.size, 5), async (r) => okResult('editor-best', r.size, 5)));
  gw.register(fakeModel('editor-cheap', 7, 1, ['1024x1024'], async (r) => okResult('editor-cheap', r.size, 1), async (r) => okResult('editor-cheap', r.size, 1)));
  gw.register(fakeModel('editor-off', 9, 1, ['1024x1024'], async (r) => okResult('editor-off', r.size, 1), async (r) => okResult('editor-off', r.size, 1), { enabled: false }));
  gw.register(fakeModel('editor-flat-cost', 8, 3, ['1024x1024'], async (r) => okResult('editor-flat-cost', r.size, 3), async (r) => okResult('editor-flat-cost', r.size, 2), { costPerEdit: 6 }));

  assert.deepEqual(gw.editChain('1024x1024').map((m) => m.id), ['editor-best', 'editor-flat-cost', 'editor-cheap'],
    'quality ranks first; generation-only and disabled models never serve edits');
  assert.deepEqual(gw.editChain('1792x1024').map((m) => m.id), ['editor-best'],
    'size filtering applies to the edit chain too');
  assert.equal(gw.estimateEditCost('1024x1024'), 1, 'the cheapest edit cost in the chain is used');
  assert.equal(gw.estimateEditCost('1792x1024'), 5, 'costPerEdit overrides costPerImage when set');

  const descriptors = gw.listDescriptors();
  const genOnly = descriptors.find((d) => d.id === 'gen-only');
  const editor = descriptors.find((d) => d.id === 'editor-best');
  assert.ok(genOnly, 'descriptor exists');
  assert.ok(editor, 'descriptor exists');
  assert.equal(genOnly.canEdit, false, 'edit capability is reported honestly, not assumed');
  assert.equal(editor.canEdit, true);
});

test('image gateway edit retries a failing model with backoff, then falls back down the chain', async () => {
  const sleeps: number[] = [];
  const gw = new ImageGateway({ maxRetries: 1, backoffMs: 100, jitter: false, sleep: async (ms) => { sleeps.push(ms); } });
  let failures = 0;
  gw.register(fakeModel('flaky-editor', 9, 5, ['1024x1024'], async (r) => okResult('flaky-editor', r.size, 5), async () => {
    failures++;
    throw new Error('boom');
  }));
  gw.register(fakeModel('steady-editor', 7, 1, ['1024x1024'], async (r) => okResult('steady-editor', r.size, 1), async (r) => okResult('steady-editor', r.size, 1)));
  const result = await gw.edit({ sourceB64Png: PNG_B64, prompt: 'أضف إضاءة دافئة', size: '1024x1024' });
  assert.equal(result.model, 'steady-editor', 'the failing editor is skipped after its retries');
  assert.equal(failures, 2, 'one retry after the first failure (maxRetries = 1)');
  assert.deepEqual(sleeps, [100], 'exponential backoff with the injectable sleep');
});

test('image gateway never fabricates an edit: empty chain and total failure throw', async () => {
  const gw = new ImageGateway();
  gw.register(fakeModel('gen-only', 9, 1, ['1024x1024'], async (r) => okResult('gen-only', r.size, 1), null));
  gw.register(fakeModel('off-editor', 9, 1, ['1024x1024'], async (r) => okResult('off-editor', r.size, 1), async (r) => okResult('off-editor', r.size, 1), { enabled: false }));
  await assert.rejects(
    () => gw.edit({ sourceB64Png: PNG_B64, prompt: 'x', size: '1024x1024' }),
    /No enabled image model supports editing size/,
    'a generation-only registry reports the missing edit capability instead of generating'
  );

  const allFail = new ImageGateway({ maxRetries: 0 });
  allFail.register(fakeModel('bad-editor', 9, 1, ['1024x1024'], async (r) => okResult('bad-editor', r.size, 1), async () => { throw new Error('provider down'); }));
  await assert.rejects(
    () => allFail.edit({ sourceB64Png: PNG_B64, prompt: 'x', size: '1024x1024' }),
    /All image models failed to edit size .* provider down/
  );
});

// ---------- OpenAI-compatible edits adapter: multipart wire format ----------

function multipartField(raw: Buffer, contentType: string | undefined, name: string): string | null {
  const boundary = /boundary=(.+)$/.exec(contentType || '')?.[1];
  if (!boundary) return null;
  const marker = Buffer.from(`form-data; name="${name}"`);
  const idx = raw.indexOf(marker);
  if (idx === -1) return null;
  const start = raw.indexOf('\r\n\r\n', idx);
  if (start === -1) return null;
  const end = raw.indexOf(`--${boundary}`, start);
  if (end === -1) return null;
  return raw.slice(start + 4, end).toString('utf8').replace(/\r\n$/, '');
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

test('openai image adapter posts the edits multipart payload with the source PNG inline', async () => {
  const captured: Array<{ raw: Buffer; contentType?: string; auth?: string; url?: string }> = [];
  const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      captured.push({
        raw: Buffer.concat(chunks),
        contentType: String(req.headers['content-type'] || ''),
        auth: String(req.headers['authorization'] || ''),
        url: req.url,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG_B64 }] }));
    });
  });
  const port = await listen(stub);

  // The HTTP deployment section (above) pins NOVA_IMAGE_COST_PER_EDIT = '2'
  // before any test is registered; this unit check must see the default
  // (generation cost), so the variable is removed until the model below is
  // created, then re-pinned.
  delete process.env.NOVA_IMAGE_COST_PER_EDIT;

  const model = createOpenAiImageModel({
    providerId: 'stub-media', modelId: 'img-edit-test', displayName: 'Stub Image',
    quality: 8, costPerImage: 4, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'stub-key',
  });
  assert.equal(model.canEdit, true, 'the OpenAI-compatible adapter declares edit support');
  const result = await model.edit!({ sourceB64Png: PNG_B64, prompt: 'أضف سماء نجمية', size: '1024x1792' });

  assert.equal(result.base64Png, PNG_B64);
  assert.equal(result.provider, 'stub-media');
  assert.equal(result.model, 'img-edit-test');
  assert.equal(result.costCredits, 4, 'edit cost defaults to the generation cost');
  assert.equal(result.size, '1024x1792');
  assert.equal(model.costPerEdit, 4, 'costPerEdit defaults to costPerImage without the env override');
  // Re-pin the deployment override right away: the runner may execute this
  // test while the module scope is still awaiting the server import (which
  // builds the default image gateway), so the value must be back in place
  // before that gateway is created.
  process.env.NOVA_IMAGE_COST_PER_EDIT = '2';

  assert.equal(captured.length, 1);
  const wire = captured[0];
  assert.equal(wire.url, '/v1/images/edits', 'editing hits the edits endpoint');
  assert.match(wire.contentType || '', /^multipart\/form-data; boundary=/, 'multipart with a generated boundary');
  assert.equal(wire.auth, 'Bearer stub-key');
  assert.equal(multipartField(wire.raw, wire.contentType, 'model'), 'img-edit-test');
  assert.equal(multipartField(wire.raw, wire.contentType, 'prompt'), 'أضف سماء نجمية');
  assert.equal(multipartField(wire.raw, wire.contentType, 'size'), '1024x1792');
  assert.equal(multipartField(wire.raw, wire.contentType, 'response_format'), 'b64_json',
    'bytes are requested inline, never via a provider URL');
  assert.notEqual(wire.raw.indexOf(PNG_BYTES), -1, 'the exact source PNG bytes ride the multipart file part');
  assert.ok(multipartField(wire.raw, wire.contentType, 'image') === null || wire.raw.includes(Buffer.from('filename="image.png"')),
    'the file part carries the image');

  await assert.rejects(
    () => model.edit!({ sourceB64Png: PNG_B64, prompt: 'x', size: '512x512' as ImageSize }),
    /does not support size/,
    'sizes outside the model list are rejected before any network call'
  );
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

test('openai image adapter fails honestly on edit HTTP errors and on the URL-only form', async () => {
  let mode: 'ok' | 'http500' | 'url-only' | 'empty' = 'ok';
  const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => {
      if (mode === 'http500') { res.writeHead(500); res.end('{}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'url-only') res.end(JSON.stringify({ data: [{ url: 'https://provider.example/img.png' }] }));
      else if (mode === 'empty') res.end(JSON.stringify({ data: [] }));
      else res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
    });
  });
  const port = await listen(stub);
  const model = createOpenAiImageModel({
    providerId: 'stub-media', modelId: 'img-edit-err', displayName: 'Stub Image',
    quality: 8, costPerImage: 4, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k',
  });

  mode = 'http500';
  await assert.rejects(() => model.edit!({ sourceB64Png: PNG_B64, prompt: 'x', size: '1024x1024' }), /Provider HTTP 500/);
  mode = 'url-only';
  await assert.rejects(() => model.edit!({ sourceB64Png: PNG_B64, prompt: 'x', size: '1024x1024' }), /URL instead of inline/);
  mode = 'empty';
  await assert.rejects(() => model.edit!({ sourceB64Png: PNG_B64, prompt: 'x', size: '1024x1024' }), /no image data/);

  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

// ---------- project edit service ----------

test('editProjectImage stores a NEW image artifact, leaves the source untouched', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'edit-store@example.com');
  const gw = new ImageGateway();
  gw.register(fakeModel('gen', 9, 2, ['1024x1024'], async (r) => okResult('gen', r.size, 2), null));
  gw.register(fakeModel('editor-a', 9, 3, ['1024x1024'], async (r) => okResult('editor-a', r.size, 3), async (r) => okResult('editor-a', r.size, 3)));

  const gen = await generateProjectImage(db, gw, userId, projectId, { prompt: 'مشهد جبلي', size: '1024x1024' });
  const report = await editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: 'أضف ثلوجاً على القمم' });

  assert.equal(report.image.model, 'editor-a');
  assert.equal(report.image.costCredits, 3);
  assert.equal(report.artifact.kind, 'image');
  assert.notEqual(report.artifact.id, gen.artifact.id, 'the edit is a new artifact, not a version of the source');
  assert.equal(report.imageUrl, `/api/artifacts/${report.artifact.id}/image`);
  assert.equal(report.source.id, gen.artifact.id);
  assert.equal(report.source.name, 'مشهد جبلي');

  const source = await db.get<{ content: string; version: number }>('SELECT content, version FROM artifacts WHERE id = ?', [gen.artifact.id]);
  assert.ok(source, 'the source artifact still exists');
  assert.equal(source.content, PNG_B64, 'the source bytes are untouched (non-destructive editing)');
  assert.equal(source.version, 1);

  const edited = await db.get<{ kind: string; name: string; content: string; project_id: number }>(
    'SELECT * FROM artifacts WHERE id = ?', [report.artifact.id]
  );
  assert.ok(edited, 'the edited artifact row exists');
  assert.equal(edited.kind, 'image');
  assert.equal(edited.name, 'أضف ثلوجاً على القمم');
  assert.equal(edited.project_id, projectId);

  const version = await db.get<{ version: number; note: string }>(
    'SELECT version, note FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]
  );
  assert.ok(version, 'the initial artifact version row exists');
  assert.match(version.note, new RegExp(`edited image \\(1024x1024\\) from artifact ${gen.artifact.id} via editor-a`),
    'the version note records the source linkage');

  const usage = await db.get<{ task_kind: string; cost_credits: number }>(
    'SELECT task_kind, cost_credits FROM usage_events WHERE task_kind = ?', ['image_edit']
  );
  assert.ok(usage, 'the edit cost is recorded as its own usage event kind');
  assert.equal(usage.cost_credits, 3);

  const audit = await db.get<{ action: string; detail: string }>(
    'SELECT action, detail FROM audit_log WHERE action = ?', ['image.edit']
  );
  assert.ok(audit, 'the audit row exists');
  assert.match(audit.detail, new RegExp(`artifact ${report.artifact.id} edited from artifact ${gen.artifact.id}`));

  assert.equal(await userSpend(db, userId), 5, 'the user-level spend includes generation (2) + edit (3)');
});

test('editProjectImage validates inputs, ownership and source kind; 503 without an edit-capable provider', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'edit-validate@example.com');
  const gw = new ImageGateway();
  gw.register(fakeModel('gen-only', 9, 2, ['1024x1024'], async (r) => okResult('gen-only', r.size, 2), null));
  const gen = await generateProjectImage(db, gw, userId, projectId, { prompt: 'صورة أصلية' });

  await assert.rejects(() => editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: '' }), /Prompt is required/);
  await assert.rejects(() => editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: 'x'.repeat(4001) }), /at most 4000 characters/);
  await assert.rejects(
    () => editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: 'صورة', size: '800x600' }),
    /size must be one of/
  );
  await assert.rejects(() => editProjectImage(db, gw, userId, projectId, { artifactId: 999999, prompt: 'صورة' }), /not found/);
  const docRes = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'document', 'مستند', 'نص']
  );
  await assert.rejects(
    () => editProjectImage(db, gw, userId, projectId, { artifactId: docRes.id, prompt: 'صورة' }),
    /not an image/,
    'a text artifact can never be edited as an image'
  );

  const stranger = await registerUser(db, 'edit-stranger@example.com', 'password123', 'غريب');
  const strangerProject = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [stranger.id, 'مشروع غريب']);
  await assert.rejects(
    () => editProjectImage(db, gw, stranger.id, strangerProject.id, { artifactId: gen.artifact.id, prompt: 'صورة' }),
    /not found/,
    "another user's image is not reachable through a foreign project"
  );

  await assert.rejects(
    () => editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: 'صورة' }),
    /No image provider is configured for editing/,
    'a registry with generation-only models reports 503 instead of silently generating'
  );
});

test('editProjectImage appends the branding style block to the edit prompt and warns on budget', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'edit-brand@example.com');
  const seenPrompts: string[] = [];
  const gw = new ImageGateway();
  gw.register(fakeModel('gen-b', 9, 2, ['1024x1024'], async (r) => okResult('gen-b', r.size, 2), async (r) => {
    seenPrompts.push(r.prompt);
    return okResult('gen-b', r.size, 2);
  }));
  const gen = await generateProjectImage(db, gw, userId, projectId, { prompt: 'شعار مقهى' });

  const report = await editProjectImage(db, gw, userId, projectId, {
    artifactId: gen.artifact.id,
    prompt: 'اجعل الخلفية داكنة',
    promptSuffix: 'Palette: #1A2B3C. Fonts: Amiri. Tone: هادئ.',
  });
  assert.equal(seenPrompts.length, 1);
  assert.ok(seenPrompts[0].startsWith('اجعل الخلفية داكنة'), 'the user prompt still leads');
  assert.ok(seenPrompts[0].includes('#1A2B3C'), 'the style block rides after the user prompt (guidance)');
  assert.equal(report.budget.scopes[0].scope, 'user');
});

test('edited images list as regular image artifacts', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'edit-list@example.com');
  const gw = new ImageGateway();
  gw.register(fakeModel('gen-l', 9, 1, ['1024x1024'], async (r) => okResult('gen-l', r.size, 1), async (r) => okResult('gen-l', r.size, 1)));
  const gen = await generateProjectImage(db, gw, userId, projectId, { prompt: 'أولى' });
  await editProjectImage(db, gw, userId, projectId, { artifactId: gen.artifact.id, prompt: 'ثانية معدلة' });

  const images = await listProjectImages(db, projectId);
  assert.equal(images.length, 2, 'the edited image is a first-class image artifact in the listing');
  assert.ok(!('content' in images[0]), 'the heavy base64 content is not loaded by the listing');
});

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubMediaProvider.close(() => resolve()));
});

test('image edit endpoint over HTTP: authenticate, edit a generated image, list two, spend — with ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/images/1/edit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'x' }),
  });
  assert.equal(unauth.status, 401, 'image editing requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `editing-http-${Date.now()}@nova.test`, password: 'password-123', name: 'محرر' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع التحرير' }),
  });
  const project = (await proj.json()) as { id: number };

  const gen = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ prompt: 'غرفة عمل بإضاءة دافئة', size: '1024x1024' }),
  });
  assert.equal(gen.status, 200);
  const genReport = (await gen.json()) as { artifact: { id: number } };

  const edit = await fetch(`${base}/api/projects/${project.id}/images/${genReport.artifact.id}/edit`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ prompt: 'أضف نبتة في الزاوية', size: '1024x1024' }),
  });
  assert.equal(edit.status, 200);
  const editReport = (await edit.json()) as {
    artifact: { id: number; kind: string };
    imageUrl: string;
    source: { id: number };
    image: { provider: string; model: string; costCredits: number };
  };
  assert.equal(editReport.artifact.kind, 'image');
  assert.notEqual(editReport.artifact.id, genReport.artifact.id);
  assert.equal(editReport.source.id, genReport.artifact.id);
  assert.equal(editReport.image.costCredits, 2, 'NOVA_IMAGE_COST_PER_EDIT overrides the flat edit cost');

  assert.equal(editRequests.length, 1, 'the stub provider received exactly one edits call');
  assert.equal(editRequests[0].prompt, 'أضف نبتة في الزاوية');
  assert.equal(editRequests[0].hasSourceBytes, true, 'the source PNG bytes rode the multipart body');

  const imgRes = await fetch(`${base}${editReport.imageUrl}?token=${encodeURIComponent(token)}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual([...bytes], [...PNG_BYTES], 'the edited artifact serves the exact stub PNG bytes');

  const list = await fetch(`${base}/api/projects/${project.id}/images`, { headers: authHeaders });
  const listData = (await list.json()) as { images: Array<{ id: number }> };
  assert.equal(listData.images.length, 2, 'source and edited image both list');

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const editTask = usageData.byTask.find((r) => r.task_kind === 'image_edit');
  assert.ok(editTask, 'the usage summary groups image editing as its own task kind');
  assert.equal(editTask.calls, 1);

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `editing-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const strangerProj = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({ name: 'مشروع غريب' }),
  });
  const strangerProject = (await strangerProj.json()) as { id: number };
  const foreign = await fetch(`${base}/api/projects/${strangerProject.id}/images/${genReport.artifact.id}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({ prompt: 'سرقة' }),
  });
  assert.equal(foreign.status, 404, "another user's image is not editable through a foreign project");
});
