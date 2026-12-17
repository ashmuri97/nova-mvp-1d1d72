import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { DataStore } from '../src/store/types.js';
import type { CompletionRequest, CompletionResult, ModelInfo } from '../src/gateway/types.js';
import {
  WORKFLOW_LIMITS, createWorkflow, listProjectWorkflows, getProjectWorkflow,
  startWorkflowRun, approveWorkflowRun, rejectWorkflowRun, getWorkflowRun,
  listWorkflowRuns, validateWorkflowStep,
} from '../src/workflows/runtime.js';

/**
 * Agents & Automation, tranche 2: the workflow builder (Phase 6).
 *
 * Coverage: workflow-definition validation (name, description, the 1…8 step
 * sequence, per-tool inputs validated at DEFINITION time — a code step needs
 * code, a chat step needs a message, a review perspective must be one of the
 * four mandates), execution with stubbed tools but REAL accounting (zero
 * planning calls — the model decides nothing; usage rows only for the real
 * services, chat accounted as "workflow_chat"), the enforced credit budget
 * (a stopped run is never completed, overshoot reported), the first-failure
 * policy (a deterministic pipeline stops at its first failed step and does
 * NOT execute the rest), the human approval gate (nothing executes before
 * approval; rejection executes nothing), transcripts stored only for
 * completed runs, migration 8 — plus one HTTP deployment test. No live
 * provider is exercised.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-workflows-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع مسارات العمل']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, 'text/plain', text.length, text]
  );
}

function okCompletion(text: string, cost = 0.08): CompletionResult {
  return { text, provider: 'stub', model: 'stub-wf-model', tokensIn: 100, tokensOut: 200, costCredits: cost, latencyMs: 4 };
}

/** A stub model that answers the real services' completions honestly. */
function stubGateway(chatCost = 0.08): ModelGateway {
  const model: ModelInfo = {
    id: 'stub-wf-model',
    displayName: 'Stub workflow model',
    capabilities: ['analysis', 'planning', 'writing'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async (req: CompletionRequest): Promise<CompletionResult> => {
      if (req.taskKind === 'analysis') {
        return okCompletion('{"summary":"جواب التحليل","findings":[],"suggestions":[]}');
      }
      return okCompletion('نص محادثة من النموذج', chatCost);
    },
  };
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(model);
  return gateway;
}

async function usageKinds(db: DataStore, userId: number): Promise<string[]> {
  const rows = await db.all<{ task_kind: string }>('SELECT task_kind FROM usage_events WHERE user_id = ? ORDER BY id', [userId]);
  return rows.map((r) => r.task_kind);
}

// ---------- step + definition validation ----------

test('workflow steps validate and normalize at definition time', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-steps@nova.test');

  assert.deepEqual(
    validateWorkflowStep({ tool: 'analysis', input: { focus: '  الجمع  ', junk: 'x' } }),
    { tool: 'analysis', input: { focus: 'الجمع' } },
    'focus is trimmed, unknown fields are dropped'
  );
  assert.deepEqual(
    validateWorkflowStep({ tool: 'review', input: { target: 'src/index.ts', perspective: 'security' } }),
    { tool: 'review', input: { target: 'src/index.ts', perspective: 'security' } }
  );
  assert.deepEqual(
    validateWorkflowStep({ tool: 'code', input: { code: '2 + 3', timeoutMs: 500 } }),
    { tool: 'code', input: { code: '2 + 3', timeoutMs: 500 } }
  );
  assert.deepEqual(
    validateWorkflowStep({ tool: 'chat', input: { message: 'لخّص' } }),
    { tool: 'chat', input: { message: 'لخّص' } }
  );
  assert.deepEqual(
    validateWorkflowStep({ tool: 'tests', input: { target: 'a.ts', focus: 'f' } }),
    { tool: 'tests', input: { target: 'a.ts', focus: 'f' } }
  );

  assert.throws(() => validateWorkflowStep('nope'), /each step must be an object/);
  assert.throws(() => validateWorkflowStep({ tool: 'browse', input: {} }), /unknown tool "browse"/);
  assert.throws(() => validateWorkflowStep({ tool: 'code', input: {} }), /a code step requires code/);
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: {} }), /a chat step requires a message/);
  assert.throws(() => validateWorkflowStep({ tool: 'review', input: { perspective: 'weird' } }), /perspective must be one of/);

  await assert.rejects(() => createWorkflow(db, userId, projectId, { steps: [{ tool: 'chat', input: { message: 'س' } }] }), /name is required/);
  await assert.rejects(() => createWorkflow(db, userId, projectId, { name: 'مسار', steps: [] }), /at least 1 step/);
  await assert.rejects(
    () => createWorkflow(db, userId, projectId, { name: 'مسار', steps: Array.from({ length: WORKFLOW_LIMITS.maxSteps + 1 }, () => ({ tool: 'chat', input: { message: 'س' } })) }),
    /at most 8 steps per workflow/
  );
  await assert.rejects(
    () => createWorkflow(db, userId, projectId, { name: 'مسار', steps: [{ tool: 'chat', input: { message: 'س' } }], maxCredits: -1 }),
    /non-negative/
  );
  await assert.rejects(
    () => createWorkflow(db, userId, projectId, { name: 'مسار', steps: [{ tool: 'chat', input: { message: 'س' } }], maxCredits: WORKFLOW_LIMITS.maxCredits + 1 }),
    /at most 5/
  );
  await assert.rejects(
    () => createWorkflow(db, userId, projectId, { name: 'مسار', steps: [{ tool: 'chat', input: { message: 'س' } }], requireApproval: 'yes' }),
    /requireApproval must be a boolean/
  );
});

test('workflow definitions store, list and scope honestly', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-def@nova.test');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'مسار الجودة',
    description: 'تحليل ثم مراجعة',
    steps: [
      { tool: 'analysis', input: { focus: 'الأخطاء' } },
      { tool: 'review', input: { perspective: 'security' } },
      { tool: 'analysis', input: {} },
    ],
    maxCredits: 2,
    requireApproval: true,
  });
  assert.equal(wf.steps.length, 3, 'a workflow may repeat a tool — the sequence is user-authored');
  assert.equal(wf.require_approval, true);

  const listed = await listProjectWorkflows(db, projectId);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].steps.map((s) => s.tool), ['analysis', 'review', 'analysis']);

  const detail = await getProjectWorkflow(db, userId, wf.id);
  assert.equal(detail.workflow.name, 'مسار الجودة');
  assert.deepEqual(detail.runs, []);

  const other = await registerUser(db, 'wf-other@nova.test', 'password123', 'غريب');
  await assert.rejects(() => getProjectWorkflow(db, other.id, wf.id), /Workflow not found/);

  const audit = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'workflow.create'");
  assert.equal(audit.length, 1);
  assert.ok(audit[0].detail.includes('analysis → review → analysis'));
  assert.ok(audit[0].detail.includes('approval required'));
});

// ---------- execution ----------

test('a workflow executes its fixed sequence with real accounting and zero planning calls', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-run@nova.test');
  await insertFile(db, projectId, userId, 'index.ts', 'export function add(a: number, b: number) { return a + b; }');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'تحليل ثم محادثة',
    steps: [
      { tool: 'analysis', input: { focus: 'الأخطاء' } },
      { tool: 'chat', input: { message: 'لخّص نتيجة التحليل' } },
    ],
    maxCredits: 1,
  });
  const run = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(run.status, 'completed', 'a finished sequence is completed');
  assert.equal(run.reason, '');
  assert.equal(run.steps_done, 2);
  assert.ok(run.credits_spent > 0, 'the real services cost real credits');

  // The key honesty of this tranche: NO planning calls at all.
  const kinds = await usageKinds(db, userId);
  assert.deepEqual(kinds, ['repository_analysis', 'workflow_chat'], 'usage rows are only the real services, chat under workflow_chat');

  const detail = await getWorkflowRun(db, userId, run.id);
  assert.equal(detail.steps.length, 2);
  assert.deepEqual(detail.steps.map((s) => s.status), ['ok', 'ok']);
  assert.equal(detail.steps[0].tool, 'analysis');
  assert.equal(detail.steps[1].tool, 'chat');

  const artifact = await db.get<{ kind: string; name: string }>(
    'SELECT kind, name FROM artifacts WHERE project_id = ? AND kind = ?', [projectId, 'workflow_run']
  );
  assert.ok(artifact, 'a completed run stores its transcript artifact');
  const versions = await db.all<{ note: string }>('SELECT note FROM artifact_versions WHERE artifact_id = (SELECT id FROM artifacts WHERE kind = ? AND project_id = ?)', ['workflow_run', projectId]);
  assert.equal(versions.length, 1);

  const audits = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'workflow.run'");
  assert.equal(audits.length, 1);
  assert.ok(audits[0].detail.includes('completed'));
});

test('the first failed step stops the pipeline — later steps are NOT executed', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-fail@nova.test');
  // No files: the analysis service answers its honest 400.

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'يفشل مبكراً',
    steps: [
      { tool: 'analysis', input: {} },
      { tool: 'chat', input: { message: 'لن تُنفَّذ' } },
    ],
    maxCredits: 1,
  });
  const run = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(run.status, 'failed');
  assert.ok(run.reason.includes('step 1'), 'the reason names the failing step');
  assert.ok(run.reason.includes('no files to analyze'));
  assert.equal(run.steps_done, 0, 'a failed step does not count as done');

  const kinds = await usageKinds(db, userId);
  assert.deepEqual(kinds, [], 'the service refuses before any model call — no fabricated usage either');

  const detail = await getWorkflowRun(db, userId, run.id);
  assert.equal(detail.steps.length, 1, 'the failed step is recorded');
  assert.equal(detail.steps[0].status, 'failed');
  assert.ok(detail.steps[0].summary.includes('no files to analyze'));

  const artifact = await db.get('SELECT id FROM artifacts WHERE project_id = ? AND kind = ?', [projectId, 'workflow_run']);
  assert.ok(!artifact, 'a failed run stores no transcript — the run + step rows are the record');
});

test('the credit budget is enforced — a stopped run is never completed', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-budget@nova.test');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'محادثتان',
    steps: [
      { tool: 'chat', input: { message: 'أولى' } },
      { tool: 'chat', input: { message: 'ثانية' } },
    ],
    maxCredits: 0.1,
  });
  const run = await startWorkflowRun(db, stubGateway(0.08), userId, wf.id);
  assert.equal(run.status, 'stopped');
  assert.ok(run.reason.includes('0.16'), 'the overshoot is reported');
  assert.ok(run.reason.includes('cap 0.1'));
  assert.equal(run.steps_done, 2, 'the executed steps are recorded honestly');
  const detail = await getWorkflowRun(db, userId, run.id);
  assert.deepEqual(detail.steps.map((s) => s.status), ['ok', 'ok']);
});

test('a code step runs in the sandbox with a genuine zero cost', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-code@nova.test');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'شيفرة فقط',
    steps: [{ tool: 'code', input: { code: '2 + 3' } }],
    maxCredits: 0,
  });
  const run = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(run.status, 'completed');
  assert.equal(run.credits_spent, 0, 'code execution is genuinely free');
  assert.equal(run.steps_done, 1);
  const detail = await getWorkflowRun(db, userId, run.id);
  assert.ok(detail.steps[0].summary.includes('ran'));
});

test('the approval gate executes nothing before approval; rejection executes nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'wf-gate@nova.test');
  await insertFile(db, projectId, userId, 'a.ts', 'export const x = 1;');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'بوابة موافقة',
    steps: [{ tool: 'chat', input: { message: 'مرحب' } }],
    maxCredits: 1,
    requireApproval: true,
  });

  const pending = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(pending.status, 'pending_approval');
  assert.deepEqual(await usageKinds(db, userId), [], 'nothing at all executes before approval');

  const rejected = await rejectWorkflowRun(db, userId, pending.id);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'rejected by the user before execution');
  assert.deepEqual(await usageKinds(db, userId), [], 'rejection executes nothing');
  await assert.rejects(() => rejectWorkflowRun(db, userId, pending.id), /not pending_approval/);
  await assert.rejects(() => approveWorkflowRun(db, stubGateway(), userId, pending.id), /not pending_approval/);

  const second = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(second.status, 'pending_approval');
  const approved = await approveWorkflowRun(db, stubGateway(), userId, second.id);
  assert.equal(approved.status, 'completed');
  assert.deepEqual(await usageKinds(db, userId), ['workflow_chat'], 'approval executes the sequence synchronously');

  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 2, 'every run — executed or not — stays in the record');
  assert.deepEqual(runs.map((r) => r.status), ['completed', 'rejected'], 'newest first');
});

// ---------- migration ----------

test('migration 8 (workflow-builder) registers and lands in the ledger', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(8));
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.ok(status.applied.some((m) => m.version === 8 && m.name === 'workflow-builder'), 'version 8 is applied and named');
  const rows = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workflow_steps'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'workflow_steps');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-workflows-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('workflow endpoints over HTTP: create, run, gate, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/workflows`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'x', steps: [{ tool: 'chat', input: { message: 'س' } }] }),
  });
  assert.equal(unauth.status, 401, 'creating a workflow requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `workflows-http-${Date.now()}@nova.test`, password: 'password-123', name: 'منسّق' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع مسارات العمل' }),
  });
  const project = (await proj.json()) as { id: number };

  const badSteps = await fetch(`${base}/api/projects/${project.id}/workflows`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'مسار', steps: [{ tool: 'browse', input: {} }] }),
  });
  assert.equal(badSteps.status, 400, 'an off-catalog tool is refused');

  const noCode = await fetch(`${base}/api/projects/${project.id}/workflows`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'مسار', steps: [{ tool: 'code', input: {} }] }),
  });
  assert.equal(noCode.status, 400, 'a code step without code is refused');

  const created = await fetch(`${base}/api/projects/${project.id}/workflows`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({
      name: 'مسار الحارس', description: 'شرح',
      steps: [{ tool: 'code', input: { code: '2 + 3' } }, { tool: 'chat', input: { message: 'مرحب' } }],
      maxCredits: 1, requireApproval: true,
    }),
  });
  assert.equal(created.status, 200);
  const { workflow } = (await created.json()) as { workflow: { id: number; steps: Array<{ tool: string }>; require_approval: boolean } };
  assert.deepEqual(workflow.steps.map((s) => s.tool), ['code', 'chat']);
  assert.equal(workflow.require_approval, true);

  const listed = await fetch(`${base}/api/projects/${project.id}/workflows`, { headers: authHeaders });
  const listedData = (await listed.json()) as { workflows: Array<{ id: number }> };
  assert.equal(listedData.workflows.length, 1);

  const detailRes = await fetch(`${base}/api/projects/${project.id}/workflows/${workflow.id}`, { headers: authHeaders });
  assert.equal(detailRes.status, 200);
  const detailData = (await detailRes.json()) as { workflow: { id: number }; runs: unknown[] };
  assert.equal(detailData.workflow.id, workflow.id);

  // The gate over HTTP: pending → reject → pending → approve → terminal.
  const start = await fetch(`${base}/api/projects/${project.id}/workflows/${workflow.id}/runs`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(start.status, 200);
  const { run: pending } = (await start.json()) as { run: { id: number; status: string } };
  assert.equal(pending.status, 'pending_approval');

  const rejectRes = await fetch(`${base}/api/workflow-runs/${pending.id}/reject`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(rejectRes.status, 200);
  const { run: rejectedRun } = (await rejectRes.json()) as { run: { status: string } };
  assert.equal(rejectedRun.status, 'rejected');

  const start2 = await fetch(`${base}/api/projects/${project.id}/workflows/${workflow.id}/runs`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  const { run: pending2 } = (await start2.json()) as { run: { id: number; status: string } };

  // Approving executes synchronously against the server's configured gateway.
  // No external key is set in this process, so the deterministic local engine
  // answers — the code step runs in the real sandbox and the chat step
  // completes with the local engine's text; the run must reach a terminal
  // status either way, never a fabricated one.
  const approve = await fetch(`${base}/api/workflow-runs/${pending2.id}/approve`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(approve.status, 200);
  const approvedRun = (await approve.json()) as { run: { status: string; reason: string; steps_done: number } };
  assert.ok(['completed', 'failed', 'stopped'].includes(approvedRun.run.status), 'the synchronous run reaches a terminal status');
  if (approvedRun.run.status === 'failed') {
    assert.ok(approvedRun.run.reason.length > 0, 'a failure carries its reason');
  }

  const detail = await fetch(`${base}/api/workflow-runs/${pending2.id}`, { headers: authHeaders });
  const detailData2 = (await detail.json()) as { run: { id: number }; steps: Array<{ status: string }> };
  assert.equal(detailData2.run.id, pending2.id);
  assert.ok(detailData2.steps.length >= 1, 'the step log is served with the run');

  const stranger = await fetch(`${base}/api/workflow-runs/999999`, { headers: authHeaders });
  assert.equal(stranger.status, 404, 'an unknown run is 404');
});
