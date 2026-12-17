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
import { extractJson, PROFILE_WEIGHTS } from '../src/gateway/util.js';
import { CompletionRequest, HealthStatus, ModelInfo, TaskKind } from '../src/gateway/types.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';

let tmpCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-phase3-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

function fakeModel(
  id: string,
  quality: number,
  cost: number,
  completeImpl?: () => Promise<{ text: string; provider: string; model: string; tokensIn: number; tokensOut: number; costCredits: number; latencyMs: number }>,
  health?: () => Promise<HealthStatus>
): ModelInfo {
  return {
    id, displayName: id, capabilities: ['simple_qa', 'analysis', 'writing', 'planning', 'data', 'file_analysis', 'education'] as TaskKind[],
    quality, speed: 7, costPer1kIn: cost, costPer1kOut: cost, languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    ...(health ? { healthCheck: health } : {}),
    complete: completeImpl ??
      (async () => ({ text: `answer from ${id}`, provider: 'fake', model: id, tokensIn: 10, tokensOut: 5, costCredits: cost, latencyMs: 1 })),
  };
}

// ---------- extractJson ----------

test('extractJson parses fenced, bare and prose-wrapped JSON, rejects invalid', () => {
  assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('[1, 2, 3]'), [1, 2, 3]);
  assert.deepEqual(extractJson('Here is the result: {"ok": true, "items": [1]} — enjoy'), { ok: true, items: [1] });
  assert.equal(extractJson('no json here at all'), undefined);
  assert.equal(extractJson('broken { not closed'), undefined);
  assert.equal(extractJson(''), undefined);
  assert.deepEqual(extractJson('{"a": "quoted } brace"}'), { a: 'quoted } brace' }, 'closing braces inside strings must not confuse the scan');
});

// ---------- routing profiles ----------

test('profile weights preserve legacy scoring (balanced = default, economy = preferCost)', () => {
  assert.deepEqual(PROFILE_WEIGHTS.balanced, { quality: 0.55, speed: 0.25, cost: 2 });
  assert.deepEqual(PROFILE_WEIGHTS.economy, { quality: 0.3, speed: 0.2, cost: 8 });
  assert.deepEqual(PROFILE_WEIGHTS.quality, { quality: 0.7, speed: 0.1, cost: 1 });
});

test('routing profiles reorder the candidate chain', () => {
  const gw = new ModelGateway();
  gw.register(fakeModel('premium', 9, 0.5));
  gw.register(fakeModel('budget', 6, 0.01));
  gw.register(createLocalModel());

  const qualityChain = gw.route('simple_qa', 'ar', { profile: 'quality' });
  assert.equal(qualityChain[0].id, 'premium', 'quality profile must rank the strong model first');

  const economyChain = gw.route('simple_qa', 'ar', { profile: 'economy' });
  assert.equal(economyChain[0].id, 'budget', 'economy profile must rank the cheap model first');
  assert.equal(economyChain[economyChain.length - 1].id, 'nova-local-economy-1', 'local engine stays the final fallback');

  const legacyChain = gw.route('simple_qa', 'ar', { preferCost: true });
  assert.deepEqual(legacyChain.map((m) => m.id), economyChain.map((m) => m.id), 'preferCost must behave exactly like the economy profile');
});

// ---------- retries ----------

test('complete() retries a transiently failing model with backoff', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const flaky = fakeModel('flaky', 9, 1, async () => {
    attempts++;
    if (attempts === 1) throw new Error('transient network blip');
    return { text: 'recovered answer', provider: 'fake', model: 'flaky', tokensIn: 1, tokensOut: 1, costCredits: 0, latencyMs: 1 };
  });
  const gw = new ModelGateway({ maxRetries: 1, backoffMs: 100, jitter: false, sleep: async (ms) => { delays.push(ms); } });
  gw.register(flaky);

  const result = await gw.complete({ messages: [{ role: 'user', content: 'مرحبا' }], taskKind: 'simple_qa', language: 'ar' });
  assert.equal(result.text, 'recovered answer');
  assert.equal(attempts, 2, 'the model must be tried exactly twice (1 retry)');
  assert.deepEqual(delays, [100], 'one backoff wait of backoffMs before the retry');
});

test('complete() retries with exponential backoff when a model keeps failing', async () => {
  const delays: number[] = [];
  let attempts = 0;
  const doomed = fakeModel('doomed', 9, 1, async () => {
    attempts++;
    throw new Error('still down');
  });
  const gw = new ModelGateway({ maxRetries: 2, backoffMs: 50, jitter: false, sleep: async (ms) => { delays.push(ms); } });
  gw.register(doomed);

  await assert.rejects(gw.complete({ messages: [{ role: 'user', content: 'hi' }], taskKind: 'simple_qa', language: 'en' }));
  assert.equal(attempts, 3, 'maxRetries=2 means three attempts');
  assert.deepEqual(delays, [50, 100], 'exponential backoff: base then 2x');
});

test('complete() falls back down the chain only after retries are exhausted', async () => {
  let failingCalls = 0;
  const failing = fakeModel('failing', 9, 0, async () => {
    failingCalls++;
    throw new Error('provider down');
  });
  const backup = fakeModel('backup', 7, 0.5);
  const gw = new ModelGateway({ maxRetries: 1, backoffMs: 1, jitter: false, sleep: async () => {} });
  gw.register(failing);
  gw.register(backup);

  const result = await gw.complete({ messages: [{ role: 'user', content: 'مرحبا' }], taskKind: 'simple_qa', language: 'ar' });
  assert.equal(result.model, 'backup');
  assert.equal(failingCalls, 2, 'first model retried once before falling back');
});

// ---------- health checks ----------

test('checkHealth aggregates probes from all models', async () => {
  const gw = new ModelGateway();
  gw.register(fakeModel('healthy', 9, 1, undefined, async () => ({ ok: true, latencyMs: 12, detail: 'HTTP 200', checkedAt: new Date().toISOString() })));
  gw.register(fakeModel('sick', 8, 1, undefined, async () => ({ ok: false, latencyMs: 5000, detail: 'timeout', checkedAt: new Date().toISOString() })));
  gw.register(fakeModel('no-probe', 7, 1));
  gw.register(createLocalModel());

  const health = await gw.checkHealth();
  assert.equal(health.length, 4);
  const byId = new Map(health.map((h) => [h.id, h]));
  assert.equal(byId.get('healthy')?.health.ok, true);
  assert.equal(byId.get('sick')?.health.ok, false);
  assert.equal(byId.get('no-probe')?.health.ok, true, 'no-probe models report their enabled state');
  assert.equal(byId.get('no-probe')?.enabled, true);
  assert.equal(byId.get('nova-local-economy-1')?.health.ok, true, 'local engine is always healthy');
  assert.ok(byId.get('nova-local-economy-1')?.health.checkedAt);
});

// ---------- structured outputs ----------

test('local engine returns a valid JSON envelope when responseFormat is json', () => {
  const out = runLocalEngine({
    messages: [{ role: 'user', content: 'اكتب لي خطة لإطلاق متجر إلكتروني' }],
    taskKind: 'planning',
    language: 'ar',
    responseFormat: 'json',
  });
  const parsed = JSON.parse(out.text) as { output: string; notice: string; taskKind: string };
  assert.equal(parsed.taskKind, 'planning');
  assert.match(parsed.output, /خطة/);
  assert.match(parsed.notice, /المحرك المحلي/);

  const plain = runLocalEngine({
    messages: [{ role: 'user', content: 'اكتب لي خطة لإطلاق متجر إلكتروني' }],
    taskKind: 'planning',
    language: 'ar',
  });
  assert.match(plain.text, /المحرك المحلي/, 'text mode keeps appending the notice');
  assert.throws(() => JSON.parse(plain.text), 'text mode output is not a JSON envelope');
});

test('openai adapter requests json_object and reports provider health', async () => {
  const realFetch = globalThis.fetch;
  const calls: Array<{ path: string; body: unknown }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    calls.push({ path: String(input), body: init?.body ? JSON.parse(init.body) : undefined });
    if (String(input).endsWith('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [] }) } as any;
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"answer": 42}' } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }) } as any;
  }) as typeof fetch;
  try {
    const model = createOpenAiCompatibleModel({
      providerId: 'stub', modelId: 'stub-model', displayName: 'Stub',
      quality: 8, speed: 8, costPer1kIn: 0.1, costPer1kOut: 0.2,
      baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'stub-key',
    });
    assert.equal(model.isEnabled(), true);

    const result = await model.complete({
      messages: [{ role: 'user', content: 'give me json' }],
      taskKind: 'simple_qa', language: 'en', responseFormat: 'json',
    });
    assert.equal(result.text, '{"answer": 42}');
    const chatCall = calls.find((c) => c.path.endsWith('/chat/completions'));
    assert.ok(chatCall);
    assert.equal((chatCall!.body as { response_format?: { type: string } }).response_format?.type, 'json_object');

    const plain = await model.complete({ messages: [{ role: 'user', content: 'plain text please' }], taskKind: 'simple_qa', language: 'en' });
    assert.ok(plain);
    const plainCall = calls.filter((c) => c.path.endsWith('/chat/completions')).pop();
    assert.equal((plainCall!.body as { response_format?: unknown }).response_format, undefined, 'text requests must not force json mode');

    const health = await model.healthCheck!();
    assert.equal(health.ok, true);
    assert.equal(health.detail, 'HTTP 200');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- orchestrator integration ----------

function localGateway(): ModelGateway {
  const gw = new ModelGateway();
  gw.register(createLocalModel());
  return gw;
}

test('orchestrator derives the routing profile from complexity and honors overrides', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'profile-user@example.com', 'password123', 'Tester');
  const orchestrator = new Orchestrator(db, localGateway());

  const short = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع' });
  assert.equal(short.plan.complexity, 'simple');
  assert.equal(short.plan.profile, 'economy', 'simple tasks default to the economy profile');

  const medium = await orchestrator.run(user.id, { goal: 'اكتب لي خطة تنفيذ متجر إلكتروني متكامل مع مراحل واضحة وتفاصيل كافية' });
  assert.equal(medium.plan.profile, 'balanced', 'standard tasks default to the balanced profile');

  const deepGoal = 'حلل ' + Array.from({ length: 50 }, (_, i) => 'جانب' + i).join(' ');
  const deep = await orchestrator.run(user.id, { goal: deepGoal });
  assert.equal(deep.plan.complexity, 'deep');
  assert.equal(deep.plan.profile, 'quality', 'deep tasks default to the quality profile');

  const forced = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع', profile: 'quality' });
  assert.equal(forced.plan.profile, 'quality', 'explicit profile override wins');
});

test('orchestrator validates JSON responses for structured output requests', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'json-user@example.com', 'password123', 'Tester');

  const good = new Orchestrator(db, localGateway());
  const okRun = await good.run(user.id, { goal: 'اكتب لي خطة لإطلاق منتج جديد كلياً', responseFormat: 'json' });
  assert.equal(okRun.validation.passed, true);
  assert.ok(okRun.validation.checks.some((c) => c === 'JSON صالح'), 'valid JSON must be acknowledged');
  assert.doesNotThrow(() => JSON.parse(okRun.completion.text));

  const bad = new ModelGateway();
  bad.register(fakeModel('non-json-provider', 9, 0.01, async () => ({
    text: 'هذه إجابة نصية طويلة جداً وليست بصيغة JSON إطلاقاً كما ترى',
    provider: 'fake', model: 'non-json-provider', tokensIn: 1, tokensOut: 1, costCredits: 0, latencyMs: 1,
  })));
  bad.register(createLocalModel());
  const badOrchestrator = new Orchestrator(db, bad);
  const badRun = await badOrchestrator.run(user.id, { goal: 'اكتب لي خطة لإطلاق منتج جديد كلياً', responseFormat: 'json' });
  assert.equal(badRun.validation.passed, false, 'non-JSON output must fail validation for json requests');
  assert.ok(badRun.validation.warnings.some((w) => w.includes('JSON')));
});

// ---------- HTTP endpoint ----------

// Isolated deployment for this file's HTTP test: its own database and a stub
// OpenAI-compatible provider, so no external network and no shared SQLite file.
const stubProvider = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: [] }));
});
await new Promise<void>((resolve) => stubProvider.listen(0, '127.0.0.1', () => resolve()));
const stubPort = (stubProvider.address() as AddressInfo).port;
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-key';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-p3-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubProvider.close(() => resolve()));
});

test('GET /api/models/health exposes per-model health over HTTP', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/models/health`);
  assert.equal(unauth.status, 401, 'health endpoint requires authentication');

  const email = `health-${Date.now()}@nova.test`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password-123', name: 'Health' }),
  });
  const regData = (await reg.json()) as { token: string };
  assert.ok(regData.token);

  const res = await fetch(`${base}/api/models/health`, { headers: { Authorization: `Bearer ${regData.token}` } });
  assert.equal(res.status, 200);
  const data = (await res.json()) as { models: Array<{ id: string; enabled: boolean; health: { ok: boolean; checkedAt: string; detail?: string } }> };
  const byId = new Map(data.models.map((m) => [m.id, m]));
  assert.equal(byId.size, 2, 'external provider + local engine');
  assert.equal(byId.get('gpt-4o-mini')?.health.ok, true, 'stubbed provider answers the probe');
  assert.equal(byId.get('nova-local-economy-1')?.health.ok, true, 'local engine is always healthy');
  for (const m of data.models) assert.ok(m.health.checkedAt, 'every health entry is timestamped');
});
