import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { runSandboxedCode, SANDBOX_LIMITS } from '../src/devstudio/sandbox.js';
import { runProjectCode } from '../src/devstudio/service.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Development Studio, tranche 1: sandboxed code execution (Phase 5).
 *
 * Unit coverage for the sandbox core (completion value, console capture,
 * compile/runtime/timeout failures reported through the outcome, the
 * nearly-empty context — no process/require/fetch/globalThis, null-proto
 * sandbox blocking constructor-chain walks — output caps, serialization
 * edge cases) and for the service (input validation, zero-cost accounting
 * as code_execution, audit rows, no artifact persistence) — plus one HTTP
 * deployment test against the real server. Everything is local and
 * deterministic: no provider, no network, nothing faked.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-devstudio-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مطور');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع تطوير']);
  return { userId: user.id, projectId: res.id };
}

// ---------- sandbox core ----------

test('sandbox runs a snippet and returns the completion value', () => {
  const out = runSandboxedCode('2 + 3');
  assert.equal(out.ok, true);
  assert.equal(out.result, '5');
  assert.equal(out.error, null);
  assert.ok(out.durationMs >= 0);
  assert.equal(out.limits, SANDBOX_LIMITS, 'the effective limits ride the outcome');
});

test('sandbox captures console output and the last expression', () => {
  const out = runSandboxedCode('const x = 10; console.log("المجموع", x); console.warn("تحذير"); x * 2');
  assert.equal(out.ok, true);
  assert.equal(out.result, '20');
  assert.equal(out.logs.length, 2);
  assert.equal(out.logs[0].level, 'log');
  assert.ok(out.logs[0].text.includes('المجموع 10'));
  assert.equal(out.logs[1].level, 'warn');
});

test('sandbox kills an infinite loop with the timeout and reports it honestly', () => {
  const out = runSandboxedCode('while (true) {}', 50);
  assert.equal(out.ok, false);
  assert.equal(out.error?.kind, 'TimeoutError');
  assert.match(out.error?.message || '', /timed out/);
  assert.ok(out.durationMs < 2000, 'the wall clock stays bounded');
});

test('sandbox reports compile and runtime failures without throwing', () => {
  const syntax = runSandboxedCode('const = ;');
  assert.equal(syntax.ok, false);
  assert.equal(syntax.error?.kind, 'SyntaxError');
  assert.equal(syntax.durationMs, 0, 'compilation never executes');
  assert.equal(syntax.result, null);

  const runtime = runSandboxedCode('throw new Error("boom")');
  assert.equal(runtime.ok, false);
  assert.equal(runtime.error?.kind, 'Error');
  assert.match(runtime.error?.message || '', /boom/, 'the message survives the context boundary (vm may prefix it)');
});

test('sandbox context has no host globals and a null-prototype sandbox', () => {
  // `globalThis` is a realm intrinsic and exists in the fresh context — what
  // must be absent is what it exposes of the HOST: process, require, fetch.
  // Sloppy-mode `this` is the context's own global object; its constructor
  // chain reaches only context-local intrinsics, which is exactly why the
  // constructor escape attempt (next test) cannot see host objects.
  const out = runSandboxedCode(
    '({ process: typeof process, require: typeof require, fetch: typeof fetch, module: typeof module,' +
    ' gpProcess: typeof globalThis.process, gpRequire: typeof globalThis.require, gpFetch: typeof globalThis.fetch })'
  );
  assert.equal(out.ok, true);
  const parsed = JSON.parse(out.result || '{}') as Record<string, string>;
  assert.equal(parsed.process, 'undefined');
  assert.equal(parsed.require, 'undefined');
  assert.equal(parsed.fetch, 'undefined');
  assert.equal(parsed.module, 'undefined');
  assert.equal(parsed.gpProcess, 'undefined');
  assert.equal(parsed.gpRequire, 'undefined');
  assert.equal(parsed.gpFetch, 'undefined');
});

test('sandbox escape attempts fail honestly: no host process through the context Function', () => {
  const out = runSandboxedCode('({}).constructor.constructor("return process")()');
  assert.equal(out.ok, false, 'the classic constructor escape cannot see host objects');
  assert.match(out.error?.message || '', /process is not defined/);
});

test('sandbox caps console output and marks truncation', () => {
  const out = runSandboxedCode('for (let i = 0; i < 3000; i++) { console.log("x".repeat(40)); }');
  assert.equal(out.ok, true);
  assert.equal(out.logsTruncated, true, 'output past the cap is dropped, marked, not silently kept');
  let chars = 0;
  for (const l of out.logs) chars += l.text.length;
  assert.ok(chars <= SANDBOX_LIMITS.maxLogChars);
});

test('sandbox serializes results honestly: undefined, circular, oversized', () => {
  assert.equal(runSandboxedCode('var a = 1;').result, null, 'no completion value → null, never "undefined" as a string');
  assert.equal(runSandboxedCode('const o = {}; o.self = o; o').result, '[unserializable]');
  const big = runSandboxedCode('"y".repeat(' + (SANDBOX_LIMITS.maxResultChars + 100) + ')');
  assert.ok(big.result !== null && big.result.length <= SANDBOX_LIMITS.maxResultChars + 20, 'oversized results are truncated and marked');
  assert.ok(big.result !== null && big.result.endsWith('…[truncated]'));
});

// ---------- service ----------

test('runProjectCode validates its inputs', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'dev-validate@example.com');
  await assert.rejects(() => runProjectCode(db, userId, projectId, { code: '' }), /code is required/);
  await assert.rejects(() => runProjectCode(db, userId, projectId, {}), /code is required/);
  await assert.rejects(
    () => runProjectCode(db, userId, projectId, { code: 'x'.repeat(SANDBOX_LIMITS.maxCodeChars + 1) }),
    /at most 64000 characters/
  );
  await assert.rejects(() => runProjectCode(db, userId, projectId, { code: '1', timeoutMs: 0 }), /positive integer/);
  await assert.rejects(() => runProjectCode(db, userId, projectId, { code: '1', timeoutMs: 5001 }), /at most 5000/);
  await assert.rejects(() => runProjectCode(db, userId, projectId, { code: '1', timeoutMs: 1.5 }), /positive integer/);
});

test('runProjectCode accounts a zero-cost run and stores no artifact', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'dev-account@example.com');

  const report = await runProjectCode(db, userId, projectId, {
    code: 'const sum = [1, 2, 3].reduce((a, b) => a + b, 0); console.log("sum", sum); sum * 10',
  });
  assert.equal(report.ok, true);
  assert.equal(report.result, '60');
  assert.equal(report.cost.credits, 0, 'local execution costs nothing and says so');
  assert.equal(report.cost.accountedTaskKind, 'code_execution');

  const usage = await db.get<{ provider: string; model: string; task_kind: string; cost_credits: number }>(
    'SELECT provider, model, task_kind, cost_credits FROM usage_events WHERE user_id = ?', [userId]
  );
  assert.ok(usage, 'the run is accounted even though it is free');
  assert.equal(usage.provider, 'nova-local');
  assert.equal(usage.model, 'sandbox-vm');
  assert.equal(usage.task_kind, 'code_execution');
  assert.equal(usage.cost_credits, 0);

  const audit = await db.get<{ action: string; detail: string }>(
    'SELECT action, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC', [userId]
  );
  assert.ok(audit, 'the audit row exists');
  assert.equal(audit.action, 'code.run');
  assert.match(audit.detail, /project 1: completed in \d+ms/);

  const artifacts = await db.all<{ id: number }>('SELECT id FROM artifacts WHERE project_id = ?', [projectId]);
  assert.equal(artifacts.length, 0, 'runs are transient: nothing is persisted as an artifact');
});

test('runProjectCode reports failed runs with the same accounting', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'dev-failed@example.com');
  const report = await runProjectCode(db, userId, projectId, { code: 'nope(' });
  assert.equal(report.ok, false);
  assert.equal(report.error?.kind, 'SyntaxError');
  const audit = await db.get<{ detail: string }>('SELECT detail FROM audit_log WHERE action = ?', ['code.run']);
  assert.ok(audit, 'the audit row exists');
  assert.match(audit.detail, /failed in 0ms/);
});

// ---------- HTTP deployment (real server, local sandbox) ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-devstudio-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('code run endpoint over HTTP: run, honest errors — with auth and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/code/run`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '1' }),
  });
  assert.equal(unauth.status, 401, 'code execution requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `devstudio-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مطور' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الكود' }),
  });
  const project = (await proj.json()) as { id: number };

  const bad = await fetch(`${base}/api/projects/${project.id}/code/run`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ code: '' }),
  });
  assert.equal(bad.status, 400);

  const run = await fetch(`${base}/api/projects/${project.id}/code/run`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ code: 'console.log("مرحبا"); 40 + 2', timeoutMs: 1000 }),
  });
  assert.equal(run.status, 200);
  const report = (await run.json()) as {
    ok: boolean; result: string | null; logs: Array<{ text: string }>;
    durationMs: number; cost: { credits: number };
  };
  assert.equal(report.ok, true);
  assert.equal(report.result, '42');
  assert.ok(report.logs[0].text.includes('مرحبا'));
  assert.equal(report.cost.credits, 0);

  const failed = await fetch(`${base}/api/projects/${project.id}/code/run`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ code: 'throw new Error("خارج")' }),
  });
  assert.equal(failed.status, 200, 'a failing snippet is a successful HTTP call with an honest body');
  const failedReport = (await failed.json()) as { ok: boolean; error: { message: string } };
  assert.equal(failedReport.ok, false);
  assert.match(failedReport.error.message, /خارج/);

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const codeTask = usageData.byTask.find((r) => r.task_kind === 'code_execution');
  assert.ok(codeTask, 'the usage summary groups code runs');
  assert.equal(codeTask.calls, 2);

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `devstudio-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/code/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({ code: '1' }),
  });
  assert.equal(foreign.status, 404, "another user's project is not found");
});
