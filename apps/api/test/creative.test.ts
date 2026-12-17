import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { setUserBudget, userSpend } from '../src/budget.js';
import { ImageGateway, ImageModelInfo, ImageRequest, ImageResult, ImageSize, isImageSize } from '../src/gateway/image-registry.js';
import { createOpenAiImageModel } from '../src/gateway/image-adapter.js';
import { generateProjectImage, listProjectImages, getImageArtifactPng } from '../src/creative/images.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Creative Studio, tranche 1: image generation (Phase 4).
 *
 * Unit coverage for the ImageGateway (ranking, size filtering, retries,
 * fallback, no-fabricated-fallback policy), the OpenAI-compatible image
 * adapter wire format (b64_json inline bytes, explicit error on the URL
 * form), the project image service (artifact storage, usage accounting,
 * budget warnings, ownership) — and one HTTP deployment test against a
 * stub image provider, mirroring the phase-3 HTTP harness. No live media
 * provider is exercised anywhere: CI has no external network.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-creative-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function fakeImageModel(
  id: string,
  quality: number,
  costPerImage: number,
  sizes: ImageSize[],
  impl: (req: ImageRequest) => Promise<ImageResult>,
  enabled = true
): ImageModelInfo {
  return {
    id, displayName: id, provider: id.split('@')[0],
    sizes, costPerImage, quality,
    isEnabled: () => enabled,
    generate: impl,
  };
}

function okResult(id: string, req: ImageRequest, cost: number): ImageResult {
  return { base64Png: PNG_B64, provider: id, model: id, size: req.size, costCredits: cost, latencyMs: 5 };
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مبدع');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'استوديو إبداعي']);
  return { userId: user.id, projectId: res.id };
}

// ---------- ImageGateway: ranking, sizes, enabled state ----------

test('image gateway ranks enabled models by quality and filters by size', () => {
  const gw = new ImageGateway();
  gw.register(fakeImageModel('cheap-low', 7, 1, ['1024x1024', '1792x1024'], async (r) => okResult('cheap-low', r, 1)));
  gw.register(fakeImageModel('best-high', 9, 5, ['1024x1024'], async (r) => okResult('best-high', r, 5)));
  gw.register(fakeImageModel('portrait-only', 8, 3, ['1024x1792'], async (r) => okResult('portrait-only', r, 3)));
  gw.register(fakeImageModel('disabled-model', 10, 1, ['1024x1024'], async (r) => okResult('disabled-model', r, 1), false));

  const landscape = gw.chain('1792x1024').map((m) => m.id);
  assert.deepEqual(landscape, ['cheap-low'], 'only the enabled landscape-capable model remains');
  const square = gw.chain('1024x1024').map((m) => m.id);
  assert.deepEqual(square, ['best-high', 'cheap-low'], 'quality ranks first; disabled models are excluded');
  assert.equal(gw.estimateCost('1792x1024'), 1);
  assert.equal(gw.estimateCost('1024x1024'), 1, 'estimate uses the cheapest model in the chain');
  assert.equal(gw.estimateCost('1024x1792'), 3);
  assert.equal(isImageSize('1024x1024'), true);
  assert.equal(isImageSize('800x600'), false);
});

test('image gateway rejects duplicate registrations and lists descriptors honestly', () => {
  const gw = new ImageGateway();
  const model = fakeImageModel('dup', 5, 2, ['1024x1024'], async (r) => okResult('dup', r, 2), false);
  gw.register(model);
  assert.throws(() => gw.register(model), /already registered/);
  const descriptors = gw.listDescriptors();
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].enabled, false, 'an unconfigured provider is reported as disabled, not hidden');
});

// ---------- ImageGateway: retries, fallback, no fabricated fallback ----------

test('image gateway retries a failing model with backoff, then falls back down the chain', async () => {
  const sleeps: number[] = [];
  const gw = new ImageGateway({ maxRetries: 1, backoffMs: 100, jitter: false, sleep: async (ms) => { sleeps.push(ms); } });
  let failures = 0;
  gw.register(fakeImageModel('flaky', 9, 5, ['1024x1024'], async (r) => {
    failures++;
    throw new Error('boom');
  }));
  gw.register(fakeImageModel('steady', 7, 1, ['1024x1024'], async (r) => okResult('steady', r, 1)));
  const result = await gw.generate({ prompt: 'لوحة تجريدية', size: '1024x1024' });
  assert.equal(result.model, 'steady', 'the failing model is skipped after its retries');
  assert.equal(failures, 2, 'one retry after the first failure (maxRetries = 1)');
  assert.deepEqual(sleeps, [100], 'exponential backoff with the injectable sleep');
});

test('image gateway never fabricates an image: empty chain and total failure throw', async () => {
  const empty = new ImageGateway();
  empty.register(fakeImageModel('off', 5, 1, ['1024x1024'], async (r) => okResult('off', r, 1), false));
  await assert.rejects(() => empty.generate({ prompt: 'x', size: '1024x1024' }), /No enabled image model supports size/);

  const allFail = new ImageGateway({ maxRetries: 0 });
  allFail.register(fakeImageModel('bad', 5, 1, ['1024x1024'], async () => { throw new Error('provider down'); }));
  await assert.rejects(() => allFail.generate({ prompt: 'x', size: '1024x1024' }), /All image models failed.*provider down/);
});

// ---------- OpenAI-compatible image adapter: wire format ----------

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

test('openai image adapter posts the generations payload and reads b64_json inline', async () => {
  const captured: Array<{ body: unknown; auth?: string }> = [];
  const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      captured.push({ body: JSON.parse(raw), auth: String(req.headers['authorization'] || '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG_B64, revised_prompt: 'p' }] }));
    });
  });
  const port = await listen(stub);

  const model = createOpenAiImageModel({
    providerId: 'stub-media', modelId: 'img-test', displayName: 'Stub Image',
    quality: 8, costPerImage: 4, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'stub-key',
  });
  assert.equal(model.isEnabled(), true);
  const result = await model.generate({ prompt: 'غروب الشمس على البحر', size: '1024x1792' });

  assert.equal(result.base64Png, PNG_B64);
  assert.equal(result.provider, 'stub-media');
  assert.equal(result.model, 'img-test');
  assert.equal(result.costCredits, 4, 'flat per-image cost');
  assert.equal(result.size, '1024x1792');

  assert.equal(captured.length, 1);
  const body = captured[0].body as { model: string; prompt: string; size: string; response_format: string };
  assert.equal(body.model, 'img-test');
  assert.equal(body.prompt, 'غروب الشمس على البحر');
  assert.equal(body.size, '1024x1792');
  assert.equal(body.response_format, 'b64_json', 'bytes are requested inline, never via a provider URL');
  assert.equal(captured[0].auth, 'Bearer stub-key');

  await assert.rejects(
    () => model.generate({ prompt: 'x', size: '512x512' as ImageSize }),
    /does not support size/,
    'sizes outside the model list are rejected before any network call'
  );
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

test('openai image adapter fails honestly on HTTP errors and on the URL-only form', async () => {
  let mode: 'ok' | 'http500' | 'url-only' | 'empty' = 'ok';
  const stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (mode === 'http500') { res.writeHead(500); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (mode === 'url-only') res.end(JSON.stringify({ data: [{ url: 'https://provider.example/img.png' }] }));
    else if (mode === 'empty') res.end(JSON.stringify({ data: [] }));
    else res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
  });
  const port = await listen(stub);
  const model = createOpenAiImageModel({
    providerId: 'stub-media', modelId: 'img-err', displayName: 'Stub Image',
    quality: 8, costPerImage: 4, baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k',
  });

  mode = 'http500';
  await assert.rejects(() => model.generate({ prompt: 'x', size: '1024x1024' }), /Provider HTTP 500/);
  mode = 'url-only';
  await assert.rejects(() => model.generate({ prompt: 'x', size: '1024x1024' }), /URL instead of inline/);
  mode = 'empty';
  await assert.rejects(() => model.generate({ prompt: 'x', size: '1024x1024' }), /no image data/);

  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

// ---------- project image service ----------

test('generateProjectImage stores an image artifact with versions, audit and usage rows', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'creative-store@example.com');
  const gw = new ImageGateway();
  gw.register(fakeImageModel('img-a', 9, 4, ['1024x1024', '1024x1792'], async (r) => okResult('img-a', r, 4)));

  const report = await generateProjectImage(db, gw, userId, projectId, { prompt: '  بانوراما صنعاء القديمة عند الغروب  ', size: '1024x1792' });

  assert.equal(report.image.model, 'img-a');
  assert.equal(report.image.costCredits, 4);
  assert.equal(report.artifact.kind, 'image');
  assert.equal(report.imageUrl, `/api/artifacts/${report.artifact.id}/image`);
  assert.equal(report.budget.scopes[0].scope, 'user');

  const artifact = await db.get<{ kind: string; name: string; content: string; project_id: number }>(
    'SELECT * FROM artifacts WHERE id = ?', [report.artifact.id]
  );
  assert.ok(artifact, 'the artifact row exists');
  assert.equal(artifact.kind, 'image');
  assert.equal(artifact.content, PNG_B64);
  assert.equal(artifact.project_id, projectId);
  assert.equal(artifact.name, 'بانوراما صنعاء القديمة عند الغروب', 'the prompt becomes the artifact name');

  const version = await db.get<{ version: number; note: string }>(
    'SELECT version, note FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]
  );
  assert.ok(version, 'the initial artifact version row exists');
  assert.equal(version.version, 1);
  assert.match(version.note, /generated image/);

  const usage = await db.get<{ task_kind: string; cost_credits: number }>(
    'SELECT task_kind, cost_credits FROM usage_events WHERE user_id = ?', [userId]
  );
  assert.ok(usage, 'image cost is recorded as a usage event');
  assert.equal(usage.task_kind, 'image_generation');
  assert.equal(usage.cost_credits, 4);

  const audit = await db.get<{ action: string }>(
    'SELECT action FROM audit_log WHERE user_id = ? ORDER BY id DESC', [userId]
  );
  assert.ok(audit, 'the audit row exists');
  assert.equal(audit.action, 'image.generate');

  assert.equal(await userSpend(db, userId), 4, 'the user-level spend includes image generation');
});

test('generateProjectImage validates the prompt and size, and 503s when no provider is configured', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'creative-validate@example.com');
  const gw = new ImageGateway();
  gw.register(fakeImageModel('off', 9, 4, ['1024x1024'], async (r) => okResult('off', r, 4), false));

  await assert.rejects(() => generateProjectImage(db, gw, userId, projectId, { prompt: '' }), /Prompt is required/);
  await assert.rejects(() => generateProjectImage(db, gw, userId, projectId, { prompt: 'x', size: '800x600' }), /size must be one of/);
  await assert.rejects(
    () => generateProjectImage(db, gw, userId, projectId, { prompt: 'صورة', size: '1024x1024' }),
    /No image provider is configured/,
    'an unconfigured deployment reports 503 instead of faking an image'
  );
});

test('generateProjectImage attaches budget warnings when the image crosses the budget', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'creative-budget@example.com');
  await setUserBudget(db, userId, 4);
  const gw = new ImageGateway();
  gw.register(fakeImageModel('img-costly', 9, 4, ['1024x1024'], async (r) => okResult('img-costly', r, 4)));

  const report = await generateProjectImage(db, gw, userId, projectId, { prompt: 'شعار مقهى مينيمالي', size: '1024x1024' });
  assert.equal(report.budget.scopes[0].spent, 4);
  assert.ok(
    report.budget.warnings.some((w) => w.includes('ميزانية') || w.includes('budget')),
    'spending exactly the user budget produces a warning'
  );
});

test('listProjectImages returns image artifacts only, without their content', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'creative-list@example.com');
  const gw = new ImageGateway();
  gw.register(fakeImageModel('img-l', 9, 1, ['1024x1024'], async (r) => okResult('img-l', r, 1)));
  await generateProjectImage(db, gw, userId, projectId, { prompt: 'صورة أولى', size: '1024x1024' });
  await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'document', 'تقرير', 'نص التقرير']
  );

  const images = await listProjectImages(db, projectId);
  assert.equal(images.length, 1, 'text artifacts are not listed as images');
  assert.equal(images[0].name, 'صورة أولى');
  assert.ok(!('content' in images[0]), 'the heavy base64 content is not loaded by the listing');
});

test('getImageArtifactPng enforces ownership and rejects non-image artifacts', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'creative-png@example.com');
  const stranger = await registerUser(db, 'stranger@example.com', 'password123', 'غريب');
  const gw = new ImageGateway();
  gw.register(fakeImageModel('img-p', 9, 1, ['1024x1024'], async (r) => okResult('img-p', r, 1)));
  const report = await generateProjectImage(db, gw, userId, projectId, { prompt: 'زخرفة هندسية', size: '1024x1024' });

  const { name, png } = await getImageArtifactPng(db, userId, report.artifact.id);
  assert.equal(name, 'زخرفة هندسية');
  assert.equal(png.length, Buffer.from(PNG_B64, 'base64').length);
  assert.deepEqual([...png], [...Buffer.from(PNG_B64, 'base64')], 'the stored base64 decodes back to the exact PNG bytes');

  await assert.rejects(() => getImageArtifactPng(db, stranger.id, report.artifact.id), /not found/);
  const docRes = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'document', 'مستند', 'نص']
  );
  await assert.rejects(() => getImageArtifactPng(db, userId, docRes.id), /not an image/);
  await assert.rejects(() => getImageArtifactPng(db, userId, 999999), /not found/);
});

// ---------- HTTP deployment (stub provider, real server) ----------

const stubImageProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
  });
});
const stubImagePort = await listen(stubImageProvider);
process.env.NOVA_IMAGE_BASE_URL = `http://127.0.0.1:${stubImagePort}/v1`;
process.env.NOVA_IMAGE_API_KEY = 'stub-image-key';
process.env.NOVA_IMAGE_MODEL = 'stub-image-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-creative-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubImageProvider.close(() => resolve()));
});

test('image endpoints over HTTP: generate, serve PNG, list, usage — with auth and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/images`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'x' }),
  });
  assert.equal(unauth.status, 401, 'image generation requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `creative-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مبدع' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الصور' }),
  });
  const project = (await proj.json()) as { id: number };

  const badSize = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ prompt: 'لوحة', size: '800x600' }),
  });
  assert.equal(badSize.status, 400);

  const gen = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ prompt: 'غرفة عمل إبداعية بإضاءة دافئة', size: '1024x1024' }),
  });
  assert.equal(gen.status, 200);
  const report = (await gen.json()) as {
    artifact: { id: number; kind: string }; imageUrl: string;
    image: { provider: string; model: string; costCredits: number };
  };
  assert.equal(report.artifact.kind, 'image');
  assert.equal(report.image.model, 'stub-image-model');

  const imgRes = await fetch(`${base}${report.imageUrl}?token=${encodeURIComponent(token)}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await imgRes.arrayBuffer());
  assert.deepEqual([...bytes], [...Buffer.from(PNG_B64, 'base64')], 'the served bytes are the exact PNG');

  const noToken = await fetch(`${base}${report.imageUrl}`);
  assert.equal(noToken.status, 401, 'serving an image still requires authentication');

  const list = await fetch(`${base}/api/projects/${project.id}/images`, { headers: authHeaders });
  const listData = (await list.json()) as { images: Array<{ id: number; kind?: string }> };
  assert.equal(listData.images.length, 1);
  assert.equal(listData.images[0].id, report.artifact.id);

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const imageTask = usageData.byTask.find((r) => r.task_kind === 'image_generation');
  assert.ok(imageTask, 'the usage summary groups image generation');
  assert.equal(imageTask.calls, 1);

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({ prompt: 'اختبار ملكية' }),
  });
  assert.equal(foreign.status, 404, 'another user project is not found');
});
