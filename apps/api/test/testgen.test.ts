import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { ModelInfo, CompletionRequest, CompletionResult } from '../src/gateway/types.js';
import {
  generateProjectTests, listProjectTestSuites, buildTestgenPrompt,
  validateTestSuiteDocument, TESTGEN_LIMITS,
} from '../src/devstudio/testgen.js';
import { buildRepositorySnapshot } from '../src/devstudio/analysis.js';
import { runSandboxedCode } from '../src/devstudio/sandbox.js';
import { HttpError } from '../src/router.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Development Studio, tranche 3: model-driven test generation (Phase 5).
 *
 * Coverage: the strict JSON prompt in both languages (self-contained-case
 * constraints, snapshot markers, target, focus), strict validation plus
 * sandbox EXECUTION of every case (honest per-case outcomes: ok, thrown
 * failure, broken code, timeout; unusable cases dropped not invented;
 * structural mismatch → honest 502), the service (wire request shape,
 * artifact/version/usage/audit rows, target validation against the
 * project's files, budget reporting, no-fabrication on garbage output,
 * empty-repo honesty) and the listing — plus one HTTP deployment test
 * against a stub OpenAI-compatible chat provider. No live provider is
 * exercised anywhere.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-testgen-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مطور');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع اختبارات']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, mime: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, mime, text.length, text]
  );
}

function fakeChatModel(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelInfo {
  return {
    id: 'stub-testgen-model',
    displayName: 'Stub testgen model',
    capabilities: ['coding'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: impl,
  };
}

function stubGateway(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelGateway {
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(fakeChatModel(impl));
  return gateway;
}

function okCompletion(text: string): CompletionResult {
  return { text, provider: 'stub', model: 'stub-testgen-model', tokensIn: 150, tokensOut: 400, costCredits: 0.09, latencyMs: 4 };
}

const CALC = 'export function calc(a: number, b: number) { return a + b; }';

const VALID_SUITE = {
  target: 'calc.ts',
  cases: [
    { name: 'جمع صحيح', code: 'function calc(a, b) { return a + b; } if (calc(2, 3) !== 5) throw new Error("calc(2,3)"); 1' },
    { name: 'رفض قيم سالبة معاً', code: 'function calc(a, b) { return a + b; } if (calc(-1, 1) !== 0) throw new Error("calc(-1,1)"); 2' },
  ],
  notes: 'الحالتان تنسخان المنطق من اللقطة — الكود مستقل ذاتياً.',
};

// ---------- prompt ----------

test('testgen prompt states the self-contained constraints, target, focus and snapshot', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-prompt@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  await insertFile(db, projectId, userId, 'huge.ts', 'text/plain', 'a'.repeat(6000 + 10));
  const snap = await buildRepositorySnapshot(db, projectId);

  const ar = buildTestgenPrompt(snap, 'calc.ts', 'حالات الحدود', 'ar');
  assert.ok(ar.includes('calc.ts'));
  assert.ok(ar.includes('اكتب حالات اختبار للملف «calc.ts»'), 'the target rides the prompt');
  assert.ok(ar.includes('بلا استيرادات'), 'the no-imports constraint is stated');
  assert.ok(ar.includes('ركّز على: حالات الحدود'), 'the focus rides the prompt');
  assert.ok(ar.includes(String(TESTGEN_LIMITS.cases)), 'the caps are stated');
  assert.ok(ar.includes('[مقتطع]'));

  const en = buildTestgenPrompt(snap, null, 'edge cases', 'en');
  assert.ok(en.includes('Write test cases for the repository as a whole'), 'a null target asks for the whole repository');
  assert.ok(en.includes('no imports (import/require)'));
  assert.ok(en.includes('edge cases'));
  assert.ok(en.includes('[TRUNCATED]'));
});

// ---------- validation + execution ----------

test('validateTestSuiteDocument executes every case and records honest outcomes', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-validate@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);

  const raw = {
    target: 'calc.ts',
    cases: [
      { name: 'نجاح', code: '1 + 1' }, // runs, completion value
      { name: 'فشل تحقق', code: 'throw new Error("خلاف التوقع")' }, // throws → failed
      { name: 'كود مكسور', code: 'nope(' }, // SyntaxError → broken, kept and flagged
      { name: 'مهلة', code: 'while (true) {}' }, // TimeoutError → killed
      { name: '', code: '1' }, // dropped: no name
      { name: 'بلا كود', code: '' }, // dropped: no code
    ],
    notes: 'ملاحظة',
  };
  const suite = validateTestSuiteDocument(raw, 'calc.ts', '', snap);
  assert.equal(suite.cases.length, 4, 'unusable cases are dropped, the rest kept');
  assert.equal(suite.cases[0].outcome.ok, true);
  assert.equal(suite.cases[0].outcome.result, '2');
  assert.equal(suite.cases[1].outcome.ok, false);
  assert.match(suite.cases[1].outcome.error?.message || '', /خلاف التوقع/);
  assert.equal(suite.cases[2].outcome.error?.kind, 'SyntaxError', 'broken generated code is flagged, not hidden');
  assert.equal(suite.cases[3].outcome.error?.kind, 'TimeoutError');
  assert.ok(suite.cases[3].outcome.durationMs < 2000, 'the per-case timeout bounds the wall clock');
  assert.equal(suite.notes, 'ملاحظة');
  assert.equal(suite.files.total, 1, 'the snapshot counts ride the stored suite');
  assert.equal(suite.target, 'calc.ts');
});

test('validateTestSuiteDocument normalizes over-length and caps the case list', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-normalize@example.com');
  await insertFile(db, projectId, userId, 'a.ts', 'text/plain', 'a');
  const snap = await buildRepositorySnapshot(db, projectId);
  const raw = {
    target: null,
    cases: Array.from({ length: TESTGEN_LIMITS.cases + 5 }, (_, i) => ({
      name: 'n'.repeat(TESTGEN_LIMITS.caseName + 10) + i,
      code: 'c'.repeat(TESTGEN_LIMITS.caseCode + 10),
    })),
    notes: 'z'.repeat(TESTGEN_LIMITS.notes + 10),
  };
  const suite = validateTestSuiteDocument(raw, null, '', snap);
  assert.equal(suite.cases.length, TESTGEN_LIMITS.cases, 'the case list is capped');
  assert.ok(suite.cases.every((c) => c.name.length === TESTGEN_LIMITS.caseName), 'names are trimmed');
  assert.ok(suite.cases.every((c) => c.code.length === TESTGEN_LIMITS.caseCode), 'code is clipped');
  assert.equal(suite.notes.length, TESTGEN_LIMITS.notes);
  assert.equal(suite.target, null);
});

test('validateTestSuiteDocument rejects structural mismatches with an honest 502', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-reject@example.com');
  await insertFile(db, projectId, userId, 'a.ts', 'text/plain', 'a');
  const snap = await buildRepositorySnapshot(db, projectId);
  assert.throws(() => validateTestSuiteDocument('نص فقط', null, '', snap), /not a JSON object/);
  assert.throws(() => validateTestSuiteDocument({}, null, '', snap), /no cases/);
  assert.throws(() => validateTestSuiteDocument({ cases: [] }, null, '', snap), /no cases/);
  assert.throws(() => validateTestSuiteDocument({ cases: [{ name: '', code: '' }] }, null, '', snap), /no usable cases/);
  const err = (() => { try { validateTestSuiteDocument(42, null, '', snap); return null; } catch (e) { return e as HttpError; } })();
  assert.ok(err && err.status === 502, 'the failure is a 502, never a fabricated suite');
});

// ---------- service ----------

test('generateProjectTests runs the wire request and stores artifact, usage and audit rows', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-happy@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);

  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify(VALID_SUITE));
  });

  const report = await generateProjectTests(db, gateway, userId, projectId, { target: 'calc.ts' }, 'ar');
  assert.equal(report.artifact.kind, 'tests');
  assert.equal(report.artifact.version, 1);
  assert.equal(report.suite.target, 'calc.ts');
  assert.equal(report.execution.casesRun, 2);
  assert.equal(report.execution.casesOk, 2);
  assert.equal(report.execution.casesFailed, 0);
  assert.ok(report.budget && report.budget.scopes, 'budget status rides the report');

  assert.equal(captured.length, 1, 'exactly one completion through the gateway');
  assert.equal(captured[0].taskKind, 'coding');
  assert.equal(captured[0].responseFormat, 'json');
  assert.equal(captured[0].language, 'ar');
  assert.ok(captured[0].messages[0].content.includes('calc.ts'), 'the snapshot rides the prompt');

  const artifact = await db.get<{ kind: string; content: string }>(
    'SELECT kind, content FROM artifacts WHERE id = ?', [report.artifact.id]
  );
  assert.ok(artifact);
  assert.equal(artifact.kind, 'tests');
  const stored = JSON.parse(artifact.content) as { cases: Array<{ outcome: { ok: boolean } }> };
  assert.equal(stored.cases.length, 2);
  assert.ok(stored.cases.every((c) => c.outcome.ok), 'the executed outcomes are stored with the suite');

  const version = await db.get<{ note: string }>('SELECT note FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]);
  assert.ok(version);
  assert.match(version.note, /2 cases \(2 ok\) for calc\.ts/);

  const usage = await db.get<{ task_kind: string; provider: string }>(
    'SELECT task_kind, provider FROM usage_events WHERE user_id = ?', [userId]
  );
  assert.ok(usage, 'the generation is accounted');
  assert.equal(usage.task_kind, 'test_generation');
  assert.equal(usage.provider, 'stub');

  const audit = await db.get<{ action: string; detail: string }>(
    'SELECT action, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC', [userId]
  );
  assert.ok(audit);
  assert.equal(audit.action, 'tests.generate');
  assert.match(audit.detail, /2 cases \(2 ok\) for calc\.ts from 1\/1 files/);
});

test('generateProjectTests validates target and focus, and refuses empty repositories — without accounting', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-400@example.com');
  const gateway = stubGateway(async () => okCompletion(JSON.stringify(VALID_SUITE)));

  await assert.rejects(
    () => generateProjectTests(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /no files to test/.test(err.message)
  );
  await assert.rejects(
    () => generateProjectTests(db, gateway, userId, projectId, { target: 'ghost.ts' }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /unknown target file "ghost\.ts"/.test(err.message)
  );
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  await assert.rejects(
    () => generateProjectTests(db, gateway, userId, projectId, { target: 'x'.repeat(TESTGEN_LIMITS.target + 1) }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /target must be at most/.test(err.message)
  );
  await assert.rejects(
    () => generateProjectTests(db, gateway, userId, projectId, { focus: 'x'.repeat(TESTGEN_LIMITS.focus + 1) }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /focus must be at most/.test(err.message)
  );
  const usage = await db.all('SELECT id FROM usage_events WHERE user_id = ?', [userId]);
  assert.equal(usage.length, 0, 'a rejected request is never accounted');
});

test('generateProjectTests fails honestly on garbage model output and stores nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-garbage@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const gateway = stubGateway(async () => okCompletion('ليس JSON {{'));
  await assert.rejects(
    () => generateProjectTests(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 502
  );
  const artifacts = await db.all('SELECT id FROM artifacts WHERE project_id = ?', [projectId]);
  assert.equal(artifacts.length, 0, 'nothing is stored when the model output is invalid — no fabrication');
  const versions = await db.all('SELECT id FROM artifact_versions');
  assert.equal(versions.length, 0);
});

test('a failing generated case is reported honestly, not hidden', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'tg-fail@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const gateway = stubGateway(async () => okCompletion(JSON.stringify({
    target: 'calc.ts',
    cases: [
      { name: 'حالة تنجح', code: '1' },
      { name: 'حالة تفشل', code: 'throw new Error("لا")' },
      { name: 'حالة مكسورة', code: '&&&' },
    ],
    notes: '',
  })));
  const report = await generateProjectTests(db, gateway, userId, projectId, { target: 'calc.ts' }, 'ar');
  assert.equal(report.execution.casesRun, 3);
  assert.equal(report.execution.casesOk, 1);
  assert.equal(report.execution.casesFailed, 2);
  assert.equal(report.suite.cases[1].outcome.ok, false);
  assert.equal(report.suite.cases[2].outcome.error?.kind, 'SyntaxError');

  const list = await listProjectTestSuites(db, projectId);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, report.artifact.id);
});

// ---------- HTTP deployment (stub chat provider, real server) ----------

const capturedWire: Array<{ prompt: string; responseFormat?: unknown }> = [];
const stubChatProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw) as { messages?: Array<{ content: string }>; response_format?: { type?: string } };
    capturedWire.push({ prompt: body.messages?.[0]?.content ?? '', responseFormat: body.response_format?.type });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(VALID_SUITE) } }],
      usage: { prompt_tokens: 100, completion_tokens: 400 },
    }));
  });
});
const stubChatPort = await new Promise<number>((resolve) => {
  stubChatProvider.listen(0, '127.0.0.1', () => resolve((stubChatProvider.address() as AddressInfo).port));
});
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubChatPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-chat-key';
process.env.NOVA_OPENAI_MODEL = 'stub-chat-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-testgen-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubChatProvider.close(() => resolve()));
});

test('test generation endpoints over HTTP: generate, list — auth, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/tests/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(unauth.status, 401, 'test generation requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `testgen-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مختبر' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الاختبارات' }),
  });
  const project = (await proj.json()) as { id: number };

  const empty = await fetch(`${base}/api/projects/${project.id}/tests/generate`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400, 'an empty repository is refused honestly, not tested');

  // Seed one repository file directly into the server's database.
  const httpDb = openDatabase(process.env.NOVA_DB_PATH as string);
  const owner = await httpDb.get<{ id: number }>('SELECT id FROM users ORDER BY id DESC LIMIT 1');
  assert.ok(owner);
  await httpDb.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [project.id, owner.id, 'calc.ts', 'text/plain', 55, CALC]
  );

  const ghost = await fetch(`${base}/api/projects/${project.id}/tests/generate`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ target: 'ghost.ts' }),
  });
  assert.equal(ghost.status, 400, 'an unknown target file is refused');

  const run = await fetch(`${base}/api/projects/${project.id}/tests/generate`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ target: 'calc.ts' }),
  });
  assert.equal(run.status, 200);
  const report = (await run.json()) as {
    artifact: { id: number; kind: string }; suite: { target: string; cases: Array<{ outcome: { ok: boolean } }> };
    execution: { casesRun: number; casesOk: number }; completion: { model: string };
  };
  assert.equal(report.artifact.kind, 'tests');
  assert.equal(report.suite.target, 'calc.ts');
  assert.equal(report.execution.casesRun, 2);
  assert.equal(report.execution.casesOk, 2, 'both stub cases pass in the real sandbox');
  assert.equal(report.completion.model, 'stub-chat-model');
  assert.equal(capturedWire.length >= 1 && capturedWire[capturedWire.length - 1].responseFormat, 'json_object', 'structured output is requested on the wire');
  assert.ok(capturedWire[capturedWire.length - 1].prompt.includes('calc.ts'), 'the file snapshot rides the wire request');
  assert.ok(capturedWire[capturedWire.length - 1].prompt.includes('بلا استيرادات'), 'the self-contained constraints ride the wire request');

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const genTask = usageData.byTask.find((r) => r.task_kind === 'test_generation');
  assert.ok(genTask, 'the usage summary groups test generations');
  assert.equal(genTask.calls, 1);

  const list = await fetch(`${base}/api/projects/${project.id}/tests`, { headers: authHeaders });
  assert.equal(list.status, 200);
  const listData = (await list.json()) as { suites: Array<{ id: number; name: string }> };
  assert.equal(listData.suites.length, 1);
  assert.equal(listData.suites[0].id, report.artifact.id);

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `testgen-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/tests/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(foreign.status, 404, "another user's project is not found");

  // the tranche-1 sandbox is the same runner used for generated cases
  const sanity = runSandboxedCode('1 + 1');
  assert.equal(sanity.ok, true);
  assert.equal(sanity.result, '2');
});
