import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import { createLocalModel } from '../src/gateway/local-engine.js';
import { scoreCompletion } from '../src/gateway/util.js';
import { CompletionRequest, CompletionResult, HealthStatus, ModelInfo, TaskKind } from '../src/gateway/types.js';
import {
  BUDGET_WARN_RATIO, budgetStatus, budgetWarnings, estimateCostCredits,
  getProjectBudget, getUserBudget, setProjectBudget, setUserBudget, projectSpend, userSpend,
} from '../src/budget.js';
import { Orchestrator } from '../src/orchestrator/orchestrator.js';

let tmpCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-phase3b-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

function fakeModel(
  id: string,
  quality: number,
  cost: number,
  completeImpl?: () => Promise<CompletionResult>,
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

function baseCompletion(text: string, costCredits: number, model: string): CompletionResult {
  return { text, provider: 'fake', model, tokensIn: 10, tokensOut: 20, costCredits, latencyMs: 1 };
}

// ---------- schema migration ----------

test('openDatabase adds budget columns to fresh and legacy databases (idempotent)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nova-p3b-mig-'));

  // A legacy pre-Phase-3b database: users/projects without budget_credits.
  const legacyPath = join(dir, 'legacy.db');
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', credits REAL NOT NULL DEFAULT 1000,
      locale TEXT NOT NULL DEFAULT 'ar', created_at TEXT NOT NULL DEFAULT 'x'
    );
    CREATE TABLE projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT NOT NULL DEFAULT 'x'
    );
  `);
  raw.close();

  const legacy = openDatabase(legacyPath);
  const userCols = (legacy.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
  const projectCols = (legacy.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(userCols.includes('budget_credits'), 'legacy users table gains budget_credits');
  assert.ok(projectCols.includes('budget_credits'), 'legacy projects table gains budget_credits');

  // Reopening must not fail (idempotent ALTER guards).
  const again = openDatabase(legacyPath);
  assert.ok((again.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).some((c) => c.name === 'budget_credits'));

  // Fresh databases get the columns too.
  const fresh = openDatabase(join(dir, 'fresh.db'));
  assert.ok((fresh.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).some((c) => c.name === 'budget_credits'));
});

// ---------- budget helpers ----------

test('user and project budgets can be set, read and cleared with validation', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'budget-set@example.com', 'password123', 'T');

  assert.equal(await getUserBudget(db, user.id), null, 'no budget by default');
  await setUserBudget(db, user.id, 500);
  assert.equal(await getUserBudget(db, user.id), 500);
  await setUserBudget(db, user.id, null);
  assert.equal(await getUserBudget(db, user.id), null, 'null clears the budget');
  await assert.rejects(setUserBudget(db, user.id, -5), 'negative budgets are rejected');
  await assert.rejects(setUserBudget(db, user.id, Number.NaN), 'NaN budgets are rejected');
  await assert.rejects(setUserBudget(db, 999999, 10), 'unknown users are rejected');

  const res = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'P');
  const pid = Number(res.lastInsertRowid);
  assert.equal(await getProjectBudget(db, pid), null);
  await setProjectBudget(db, pid, 250.5);
  assert.equal(await getProjectBudget(db, pid), 250.5);
  await setProjectBudget(db, pid, null);
  assert.equal(await getProjectBudget(db, pid), null);
  await assert.rejects(setProjectBudget(db, pid, -1), 'negative project budgets are rejected');
});

test('spend aggregates user usage events and project conversations', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'budget-spend@example.com', 'password123', 'T');
  const project = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'P');
  const pid = Number(project.lastInsertRowid);
  const conv = db.prepare('INSERT INTO conversations (project_id, user_id, title) VALUES (?, ?, ?)').run(pid, user.id, 'c');
  const cid = Number(conv.lastInsertRowid);

  db.prepare(`INSERT INTO usage_events (user_id, provider, model, task_kind, cost_credits) VALUES (?, 'fake', 'm', 'simple_qa', ?)`).run(user.id, 1.5);
  db.prepare(`INSERT INTO usage_events (user_id, provider, model, task_kind, cost_credits) VALUES (?, 'fake', 'm', 'writing', ?)`).run(user.id, 0.5);
  db.prepare(`INSERT INTO messages (conversation_id, role, content, cost_credits) VALUES (?, 'assistant', 'x', ?)`).run(cid, 3);
  db.prepare(`INSERT INTO messages (conversation_id, role, content, cost_credits) VALUES (?, 'user', 'q', ?)`).run(cid, 0);

  assert.equal(await userSpend(db, user.id), 2, 'user spend sums usage events');
  assert.equal(await projectSpend(db, pid), 3, 'project spend sums assistant message costs of its conversations');

  const statuses = await budgetStatus(db, user.id, pid);
  assert.equal(statuses.length, 2);
  assert.equal(statuses[0].scope, 'user');
  assert.equal(statuses[0].spent, 2);
  assert.equal(statuses[1].scope, 'project');
  assert.equal(statuses[1].spent, 3);

  // Without a project only the user scope is reported.
  assert.equal((await budgetStatus(db, user.id)).length, 1);
});

test('budgetWarnings fire at the limit and near it, never without a budget', () => {
  const spent = 8;
  assert.equal(budgetWarnings([{ scope: 'user', limit: null, spent, remaining: null }], 'ar').length, 0, 'no budget → no warnings');

  const exceeded = budgetWarnings([{ scope: 'user', limit: 8, spent: 9, remaining: -1 }], 'ar');
  assert.equal(exceeded.length, 1);
  assert.match(exceeded[0], /الميزانية/);

  const near = budgetWarnings([{ scope: 'user', limit: 10, spent: BUDGET_WARN_RATIO * 10, remaining: 2 }], 'ar');
  assert.equal(near.length, 1);
  assert.match(near[0], /اقترب/);

  const comfortable = budgetWarnings([{ scope: 'user', limit: 10, spent: 1, remaining: 9 }], 'ar');
  assert.equal(comfortable.length, 0);

  const en = budgetWarnings([{ scope: 'project', limit: 5, spent: 6, remaining: -1 }], 'en');
  assert.match(en[0], /budget/);
});

test('estimateCostCredits scales with prompt size and model price', () => {
  const cheap = fakeModel('cheap', 5, 0.1);
  const expensive = fakeModel('expensive', 5, 10);
  const short = 'سؤال قصير';
  const long = 'شرح '.repeat(200);
  assert.ok(estimateCostCredits(long, expensive) > estimateCostCredits(short, expensive), 'longer prompts cost more');
  assert.ok(estimateCostCredits(long, expensive) > estimateCostCredits(long, cheap), 'expensive models cost more');
  assert.ok(estimateCostCredits(long, expensive) > 0);
});

// ---------- heuristic scorer ----------

test('scoreCompletion rewards matching language, length, structure and valid JSON', () => {
  const arReq: CompletionRequest = { messages: [], taskKind: 'education', language: 'ar' };
  const arAnswer = baseCompletion('شرح مفصل للموضوع:\n- النقطة الأولى مفصلة جداً\n- النقطة الثانية مفصلة جداً\n- النقطة الثالثة مفصلة جداً\n' + 'وهذا استطراد عربي طويل يضيف عمقاً للإجابة ويزيد حجمها. '.repeat(5), 0, 'ar-model');
  const enAnswer = baseCompletion('A detailed answer in English instead:\n- first point\n- second point\n- third point\n' + 'and a long English digression that adds depth and volume. '.repeat(5), 0, 'en-model');
  assert.ok(scoreCompletion(arAnswer, arReq) > scoreCompletion(enAnswer, arReq), 'Arabic answers win for Arabic requests');

  const short = baseCompletion('ok', 0, 'short-model');
  assert.ok(scoreCompletion(short, arReq) < scoreCompletion(arAnswer, arReq), 'too-short answers score lower');

  const jsonReq: CompletionRequest = { messages: [], taskKind: 'data', language: 'en', responseFormat: 'json' };
  const goodJson = baseCompletion(JSON.stringify({ result: 'x'.repeat(100) }), 0, 'json-model');
  const badJson = baseCompletion('this is definitely not json at all', 0, 'text-model');
  assert.ok(scoreCompletion(goodJson, jsonReq) - scoreCompletion(badJson, jsonReq) >= 6, 'JSON validity swings the score by at least 6');
});

// ---------- multi-model evaluation (gateway) ----------

test('completeEvaluated runs candidates and picks the highest score', async () => {
  const gw = new ModelGateway({ maxRetries: 0 });
  const poor = fakeModel('poor', 9, 1, async () => baseCompletion('no', 1, 'poor'));
  const rich = fakeModel('rich', 5, 1, async () => baseCompletion(
    'شرح مفصل للموضوع:\n- النقطة الأولى مفصلة جداً\n- النقطة الثانية مفصلة جداً\n- النقطة الثالثة مفصلة جداً\n' + 'وهذا استطراد عربي طويل يضيف عمقاً للإجابة ويزيد حجمها. '.repeat(5), 1, 'rich')
  );
  gw.register(poor);
  gw.register(rich);
  gw.register(createLocalModel());

  const { result, evaluation } = await gw.completeEvaluated(
    { messages: [{ role: 'user', content: 'اشرح لي الموضوع بالتفصيل' }], taskKind: 'education', language: 'ar' }
  );
  assert.equal(result.model, 'rich', 'the higher-scoring candidate wins');
  assert.equal(evaluation.chosen, 'rich');
  assert.equal(evaluation.candidates.length, 2, 'the local engine is not an MME candidate');
  assert.ok(evaluation.candidates.every((c) => typeof c.score === 'number'));
  assert.match(evaluation.reason, /highest heuristic score/);
});

test('completeEvaluated records failures and falls back when all candidates fail', async () => {
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(fakeModel('broken', 9, 1, async () => { throw new Error('provider exploded'); }));
  gw.register(createLocalModel());

  const { result, evaluation } = await gw.completeEvaluated(
    { messages: [{ role: 'user', content: 'اشرح' }], taskKind: 'education', language: 'ar' }
  );
  assert.equal(evaluation.candidates.length, 0);
  assert.equal(evaluation.failed.length, 1);
  assert.equal(evaluation.failed[0].model, 'broken');
  assert.match(evaluation.failed[0].reason, /exploded/);
  assert.equal(result.model, 'nova-local-economy-1', 'falls back to the local engine');
  assert.match(evaluation.reason, /failed/);
});

test('completeEvaluated with no external models degrades to the standard chain', async () => {
  const gw = new ModelGateway();
  gw.register(createLocalModel());
  const { result, evaluation } = await gw.completeEvaluated(
    { messages: [{ role: 'user', content: 'اكتب لي خطة' }], taskKind: 'planning', language: 'ar' }
  );
  assert.equal(result.model, 'nova-local-economy-1');
  assert.equal(evaluation.candidates.length, 0);
  assert.match(evaluation.reason, /no external candidates/);
});

// ---------- orchestrator: MME + budgets ----------

function mmeGateway(): ModelGateway {
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(fakeModel('poor', 9, 1, async () => baseCompletion('no', 1, 'poor')));
  gw.register(fakeModel('rich', 5, 1, async () => baseCompletion(
    'شرح مفصل للموضوع:\n- النقطة الأولى مفصلة جداً\n- النقطة الثانية مفصلة جداً\n- النقطة الثالثة مفصلة جداً\n' + 'وهذا استطراد عربي طويل يضيف عمقاً للإجابة ويزيد حجمها. '.repeat(5), 1, 'rich')
  ));
  gw.register(createLocalModel());
  return gw;
}

test('orchestrator runs MME when requested and reports evaluation and budget', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'mme-user@example.com', 'password123', 'T');
  const orchestrator = new Orchestrator(db, mmeGateway());

  const r = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع بالتفصيل', mme: true });
  assert.equal(r.plan.mme, true);
  assert.ok(r.evaluation, 'evaluation is attached');
  assert.equal(r.evaluation!.chosen, 'rich');
  assert.equal(r.completion.model, 'rich');
  assert.equal(r.evaluation!.candidates.length, 2);

  const plain = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع بالتفصيل' });
  assert.equal(plain.plan.mme, false, 'mme is opt-in');
  assert.equal(plain.evaluation, undefined, 'no evaluation without mme');
  assert.ok(plain.budget, 'budget summary is always attached');
  assert.equal(plain.budget.scopes[0].scope, 'user');
  assert.ok(plain.messageId > 0);
});

test('orchestrator warns without blocking when an operation exceeds the budget', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'budget-exceeded@example.com', 'password123', 'T');
  await setUserBudget(db, user.id, 1);
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(fakeModel('expensive', 9, 4, async () => baseCompletion(
    'شرح مفصل للموضوع:\n- النقطة الأولى مفصلة جداً\n- النقطة الثانية مفصلة جداً\n- النقطة الثالثة مفصلة جداً\n' + 'وهذا استطراد عربي طويل يضيف عمقاً للإجابة ويزيد حجمها. '.repeat(5), 4, 'expensive')
  ));
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع بالتفصيل' });
  assert.equal(r.completion.model, 'expensive', 'the operation still executes (soft limit)');
  assert.equal(r.budget.scopes[0].limit, 1);
  assert.equal(r.budget.scopes[0].spent, 4, 'spend is recorded after the run');
  assert.ok(r.budget.warnings.some((w) => w.includes('الميزانية')), 'exceeding the budget warns');
  assert.equal(r.validation.passed, true, 'budget warnings are not validation failures');
});

test('orchestrator warns when spend approaches the budget (80%)', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'budget-near@example.com', 'password123', 'T');
  await setUserBudget(db, user.id, 10);
  const gw = new ModelGateway({ maxRetries: 0 });
  gw.register(fakeModel('mid-cost', 9, 8.5, async () => baseCompletion(
    'شرح مفصل للموضوع:\n- النقطة الأولى مفصلة جداً\n- النقطة الثانية مفصلة جداً\n- النقطة الثالثة مفصلة جداً\n' + 'وهذا استطراد عربي طويل يضيف عمقاً للإجابة ويزيد حجمها. '.repeat(5), 8.5, 'mid-cost')
  ));
  gw.register(createLocalModel());
  const orchestrator = new Orchestrator(db, gw);

  const r = await orchestrator.run(user.id, { goal: 'اشرح لي الموضوع بالتفصيل' });
  assert.equal(r.budget.scopes[0].spent, 8.5);
  assert.ok(r.budget.warnings.some((w) => w.includes('اقترب')), 'the near-limit warning fires');
});

// ---------- HTTP layer (isolated deployment) ----------

// Isolated deployment for this file's HTTP tests: its own database and a stub
// OpenAI-compatible provider (answers with an empty model list, so chat calls
// fail and fall back to the local engine).
const stubProvider = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data: [] }));
});
await new Promise<void>((resolve) => stubProvider.listen(0, '127.0.0.1', () => resolve()));
const stubPort = (stubProvider.address() as AddressInfo).port;
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-key';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-p3b-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubProvider.close(() => resolve()));
});

test('budget endpoints and MME chat options work over HTTP', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'http-budget@example.com', password: 'password-123', name: 'B' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // User budget: set, reject invalid, clear, set again.
  const setMe = await fetch(`${base}/api/me`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: 100 }) });
  assert.equal(setMe.status, 200);
  const setMeData = (await setMe.json()) as { budget: number | null };
  assert.equal(setMeData.budget, 100);

  const badMe = await fetch(`${base}/api/me`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: -1 }) });
  assert.equal(badMe.status, 400);
  const missingMe = await fetch(`${base}/api/me`, { method: 'PATCH', headers: auth, body: JSON.stringify({}) });
  assert.equal(missingMe.status, 400);

  const clearMe = await fetch(`${base}/api/me`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: null }) });
  assert.equal(((await clearMe.json()) as { budget: number | null }).budget, null);
  await fetch(`${base}/api/me`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: 100 }) });

  // Project budget.
  const project = await fetch(`${base}/api/projects`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'ميزانية' }) });
  const projectData = (await project.json()) as { id: number };
  const setBudget = await fetch(`${base}/api/projects/${projectData.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: 50 }) });
  const budgetRow = (await setBudget.json()) as { budget_credits: number | null };
  assert.equal(budgetRow.budget_credits, 50);
  const badBudget = await fetch(`${base}/api/projects/${projectData.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ budgetCredits: 'abc' }) });
  assert.equal(badBudget.status, 400);

  // Chat with MME: the stub provider fails, so the gateway falls back to the
  // local engine and the evaluation reports the failure.
  const chat = await fetch(`${base}/api/chat`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ message: 'اشرح لي الموضوع بالتفصيل', mme: true }),
  });
  assert.equal(chat.status, 200);
  const chatData = (await chat.json()) as {
    plan: { mme: boolean };
    completion: { model: string };
    evaluation: { failed: Array<{ model: string }>; reason: string };
    budget: { scopes: Array<{ scope: string; limit: number | null }> };
  };
  assert.equal(chatData.plan.mme, true);
  assert.equal(chatData.completion.model, 'nova-local-economy-1');
  assert.equal(chatData.evaluation.failed.length, 1);
  assert.match(chatData.evaluation.reason, /failed/);
  assert.equal(chatData.budget.scopes[0].scope, 'user');
  assert.equal(chatData.budget.scopes[0].limit, 100);

  // Invalid mme values are rejected.
  const badMme = await fetch(`${base}/api/chat`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ message: 'hi', mme: 'yes' }),
  });
  assert.equal(badMme.status, 400);

  // Usage summary carries budget status for the user and every project.
  const usage = await fetch(`${base}/api/usage/summary`, { headers: auth });
  const usageData = (await usage.json()) as {
    budgets: {
      user: { limit: number | null; spent: number; remaining: number | null };
      projects: Array<{ id: number; limit: number | null; spent: number }>;
    };
  };
  assert.equal(usageData.budgets.user.limit, 100);
  assert.equal(usageData.budgets.user.spent, 0, 'the local engine is free');
  assert.equal(usageData.budgets.projects.length, 1);
  assert.equal(usageData.budgets.projects[0].limit, 50);
});

test('streaming chat delivers MME as a single delta and a done event with the evaluation', async () => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `stream-${Date.now()}@nova.test`, password: 'password-123', name: 'S' }),
  });
  const { token } = (await reg.json()) as { token: string };

  const res = await fetch(`${base}/api/chat/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'اكتب لي خطة لإطلاق منتج جديد', mme: true }),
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
  assert.equal(deltas.length, 1, 'MME delivers the winning text as one delta after judging');
  assert.ok(typeof deltas[0].data.text === 'string' && deltas[0].data.text.length > 0, 'the winning text arrives as a delta');
  assert.ok(typeof done.data.evaluation === 'object' && done.data.evaluation !== null, 'the evaluation rides the done event');
  assert.ok(done.data.budget && Array.isArray(done.data.budget.scopes), 'the budget rides the done event');
  assert.equal(done.data.plan.mme, true);
  assert.equal(done.data.completion.model, 'nova-local-economy-1');
});
