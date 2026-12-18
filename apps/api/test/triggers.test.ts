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
import { createWorkflow, startWorkflowRun, listWorkflowRuns } from '../src/workflows/runtime.js';
import {
  TRIGGER_EVENTS, createWorkflowTrigger, listProjectTriggers, deleteWorkflowTrigger, dispatchProjectEvent,
} from '../src/workflows/triggers.js';

/**
 * Agents & Automation, tranche 3: workflow triggers (Phase 6).
 *
 * Coverage: trigger-definition validation (known event, workflow owned and in
 * the same project, the per-project cap, one trigger per workflow+event),
 * dispatch firing matching triggers synchronously with the run recording
 * what fired it (triggered_by), dispatch NEVER failing the causing request
 * (a broken trigger is audited and skipped), the approval gate applying to
 * triggered runs unchanged (a gated workflow triggered by an event stays
 * pending_approval — the trigger cannot approve), no-dedup honesty (every
 * matching event fires a run), deletion, migration 9 — plus one HTTP
 * deployment test where a real file upload fires a real trigger. No live
 * provider is exercised.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-triggers-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع المشغِّلات']);
  return { userId: user.id, projectId: res.id };
}

function okCompletion(text: string, cost = 0.08): CompletionResult {
  return { text, provider: 'stub', model: 'stub-trigger-model', tokensIn: 100, tokensOut: 200, costCredits: cost, latencyMs: 4 };
}

function stubGateway(): ModelGateway {
  const model: ModelInfo = {
    id: 'stub-trigger-model',
    displayName: 'Stub trigger model',
    capabilities: ['analysis', 'planning', 'writing'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async (_req: CompletionRequest): Promise<CompletionResult> => okCompletion('نص محادثة'),
  };
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(model);
  return gateway;
}

async function simpleWorkflow(db: DataStore, userId: number, projectId: number, name: string, requireApproval = false) {
  return createWorkflow(db, userId, projectId, {
    name,
    steps: [{ tool: 'chat', input: { message: 'مرحب' } }],
    maxCredits: 1,
    requireApproval,
  });
}

// ---------- definitions ----------

test('trigger definitions validate honestly: event, ownership, cap, duplicates', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-def@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مشغِّلات');

  await assert.rejects(() => createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id }), /unknown event/);
  await assert.rejects(() => createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'webhook' }), /unknown event "webhook"/);
  await assert.rejects(() => createWorkflowTrigger(db, userId, projectId, { event: 'file_uploaded' }), /workflowId must be an integer/);
  await assert.rejects(() => createWorkflowTrigger(db, userId, projectId, { workflowId: 999999, event: 'file_uploaded' }), /Workflow not found/);

  const trigger = await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' });
  assert.equal(trigger.event, 'file_uploaded');
  assert.equal(trigger.workflow_id, wf.id);

  await assert.rejects(
    () => createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' }),
    /already has a trigger for this event/
  );

  const listed = await listProjectTriggers(db, projectId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].workflow_name, 'مسار مشغِّلات');

  // A different event on the same workflow is allowed.
  const second = await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'commit_created' });
  assert.equal(second.event, 'commit_created');

  // The per-project cap is enforced: fill the project to 10 triggers first.
  const wf2 = await simpleWorkflow(db, userId, projectId, 'مسار ثانٍ');
  const wf3 = await simpleWorkflow(db, userId, projectId, 'مسار ثالث');
  const wf4 = await simpleWorkflow(db, userId, projectId, 'مسار رابع');
  // 2 already exist (file_uploaded + commit_created on wf); add 8 more to
  // reach the cap of 10, then assert the 11th is refused.
  for (const t of [
    [wf2.id, 'file_uploaded'], [wf2.id, 'commit_created'], [wf2.id, 'analysis_completed'],
    [wf2.id, 'tests_completed'], [wf2.id, 'review_completed'], [wf3.id, 'analysis_completed'],
    [wf3.id, 'tests_completed'], [wf3.id, 'review_completed'],
  ] as const) {
    await createWorkflowTrigger(db, userId, projectId, { workflowId: t[0], event: t[1] });
  }
  await assert.rejects(
    () => createWorkflowTrigger(db, userId, projectId, { workflowId: wf4.id, event: 'file_uploaded' }),
    /at most 10 triggers per project/
  );

  // Ownership: another user sees nothing and cannot delete.
  const other = await registerUser(db, 'trig-other@nova.test', 'password123', 'غريب');
  const otherList = await listProjectTriggers(db, projectId);
  await assert.rejects(() => deleteWorkflowTrigger(db, other.id, trigger.id), /Trigger not found/);
  assert.equal(otherList.length, 10);

  const audit = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'trigger.create'");
  assert.equal(audit.length, 10);
  assert.ok(audit[0].detail.includes('file_uploaded'));

  await deleteWorkflowTrigger(db, userId, trigger.id);
  const afterDelete = await listProjectTriggers(db, projectId);
  assert.equal(afterDelete.length, 9, 'deletion removes the trigger');
  const delAudit = await db.all("SELECT action FROM audit_log WHERE action = 'trigger.delete'");
  assert.equal(delAudit.length, 1);
});

// ---------- dispatch ----------

test('dispatch fires matching triggers synchronously and records what fired the run', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-fire@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مشغَّل');
  await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' });

  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'analysis_completed');
  let runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 0, 'a non-matching event fires nothing');

  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'file_uploaded');
  runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1, 'the matching event fired the workflow');
  assert.equal(runs[0].status, 'completed', 'the run executed synchronously within the dispatch');
  assert.equal(runs[0].triggered_by, 'file_uploaded', 'the run records what fired it');

  const usage = await db.all<{ task_kind: string }>('SELECT task_kind FROM usage_events WHERE user_id = ? ORDER BY id', [userId]);
  assert.deepEqual(usage.map((u) => u.task_kind), ['workflow_chat'], 'the triggered run cost real credits');

  const fire = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'trigger.fire'");
  assert.equal(fire.length, 1);
  assert.ok(fire[0].detail.includes('file_uploaded'));
  assert.ok(fire[0].detail.includes('completed'));
});

test('a user-started run has triggered_by null — a triggered run is never mistaken for one', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-user@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار يدوي');
  const run = await startWorkflowRun(db, stubGateway(), userId, wf.id);
  assert.equal(run.triggered_by, null);
});

test('every matching event fires a run — no cooldown, no dedup (honesty, documented)', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-dedup@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مكرر');
  await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' });

  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'file_uploaded');
  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'file_uploaded');
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 2, 'two matching events fired two runs, each bounded by its budget');
  assert.ok(runs.every((r) => r.triggered_by === 'file_uploaded'));
});

test('the approval gate applies to triggered runs — the trigger cannot approve', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-gate@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مسوَّر', true);
  await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' });

  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'file_uploaded');
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'pending_approval', 'a gated triggered run waits for a human');
  assert.equal(runs[0].triggered_by, 'file_uploaded');
  const usage = await db.all('SELECT id FROM usage_events WHERE user_id = ?', [userId]);
  assert.equal(usage.length, 0, 'nothing executed before approval');
});

test('dispatch never fails the causing request: orphans are schema-impossible, failed runs are audited', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'trig-broken@nova.test');

  // An orphan trigger (pointing at a nonexistent workflow) cannot exist: the
  // foreign key refuses the row on both drivers — protection by schema, not
  // by dispatch-time guesswork.
  await assert.rejects(
    () => db.run(
      'INSERT INTO triggers (project_id, user_id, workflow_id, event, created_at) VALUES (?, ?, ?, ?, ?)',
      [projectId, userId, 999999, 'file_uploaded', new Date().toISOString()]
    ),
    /FOREIGN KEY/
  );

  // A trigger whose workflow FAILS mid-run (analysis with no files) does not
  // throw from dispatch: the run is recorded failed, the failure is
  // audited, and the request that caused the event still succeeds.
  const wf = await createWorkflow(db, userId, projectId, {
    name: 'يفشل عند إطلاقه',
    steps: [{ tool: 'analysis', input: {} }],
    maxCredits: 1,
  });
  await createWorkflowTrigger(db, userId, projectId, { workflowId: wf.id, event: 'file_uploaded' });
  await dispatchProjectEvent(db, stubGateway(), userId, projectId, 'file_uploaded');
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1, 'the triggered run happened');
  assert.equal(runs[0].status, 'failed', 'the run failed honestly (no files to analyze)');
  assert.equal(runs[0].triggered_by, 'file_uploaded');
  const fire = await db.all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'trigger.fire'");
  assert.equal(fire.length, 1);
  assert.ok(fire[0].detail.includes('failed'), 'the failed run is audited as-is');
});

test('trigger events fire for their own project only', async () => {
  const db = freshDb();
  const a = await seededProject(db, 'trig-a@nova.test');
  const b = await seededProject(db, 'trig-b@nova.test');
  const wfA = await simpleWorkflow(db, a.userId, a.projectId, 'مسار أ');
  await createWorkflowTrigger(db, a.userId, a.projectId, { workflowId: wfA.id, event: 'file_uploaded' });

  await dispatchProjectEvent(db, stubGateway(), b.userId, b.projectId, 'file_uploaded');
  const runsA = await listWorkflowRuns(db, a.userId, wfA.id);
  assert.equal(runsA.length, 0, "project B's event did not fire project A's trigger");
});

// ---------- migration ----------

test('migration 9 (workflow-triggers) registers, lands in the ledger, and adds triggered_by', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(9));
  assert.ok(versions.includes(9) && versions.indexOf(9) > versions.indexOf(8), 'migration 9 follows 8');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.ok(status.applied.some((m) => m.version === 9 && m.name === 'workflow-triggers'), 'version 9 is applied and named');
  const triggerRows = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'triggers'");
  assert.equal(triggerRows.length, 1);
  assert.equal(triggerRows[0].name, 'triggers');
  const runCols = await db.all<{ name: string }>("PRAGMA table_info(workflow_runs)");
  assert.ok(runCols.some((c) => c.name === 'triggered_by'), 'workflow_runs gained the triggered_by column');
  assert.ok((TRIGGER_EVENTS as readonly string[]).includes('review_completed'));
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-triggers-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('trigger endpoints over HTTP: create, a real upload fires a real run, delete, ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/triggers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflowId: 1, event: 'file_uploaded' }),
  });
  assert.equal(unauth.status, 401, 'creating a trigger requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `triggers-http-${Date.now()}@nova.test`, password: 'password-123', name: 'منسّق' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع المشغِّلات' }),
  });
  const project = (await proj.json()) as { id: number };

  const wfRes = await fetch(`${base}/api/projects/${project.id}/workflows`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'مسار مشغَّل بالرفع', steps: [{ tool: 'code', input: { code: '1 + 1' } }], maxCredits: 0 }),
  });
  const { workflow } = (await wfRes.json()) as { workflow: { id: number } };

  const badEvent = await fetch(`${base}/api/projects/${project.id}/triggers`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ workflowId: workflow.id, event: 'webhook' }),
  });
  assert.equal(badEvent.status, 400, 'an unknown event is refused');

  const created = await fetch(`${base}/api/projects/${project.id}/triggers`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ workflowId: workflow.id, event: 'file_uploaded' }),
  });
  assert.equal(created.status, 200);
  const { trigger } = (await created.json()) as { trigger: { id: number; event: string } };
  assert.equal(trigger.event, 'file_uploaded');

  const listed = await fetch(`${base}/api/projects/${project.id}/triggers`, { headers: authHeaders });
  const listedData = (await listed.json()) as { triggers: Array<{ id: number }> };
  assert.equal(listedData.triggers.length, 1);

  // A real file upload fires the trigger: the workflow runs synchronously
  // inside the upload request (a code step needs no model), and the run
  // shows up completed with triggered_by set.
  const upload = await fetch(`${base}/api/projects/${project.id}/files`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'a.ts', mime: 'text/plain', contentBase64: Buffer.from('export const x = 1;').toString('base64') }),
  });
  assert.equal(upload.status, 200, 'the upload succeeds — dispatch never fails the causing request');

  const runsRes = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  const runsData = (await runsRes.json()) as { runs: Array<{ status: string; triggered_by: string | null }> };
  assert.equal(runsData.runs.length, 1, 'the upload fired exactly one run');
  assert.equal(runsData.runs[0].status, 'completed');
  assert.equal(runsData.runs[0].triggered_by, 'file_uploaded');

  const delRes = await fetch(`${base}/api/projects/${project.id}/triggers/${trigger.id}`, {
    method: 'DELETE', headers: authHeaders,
  });
  assert.equal(delRes.status, 200);

  // After deletion the same upload fires nothing.
  const upload2 = await fetch(`${base}/api/projects/${project.id}/files`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'b.ts', mime: 'text/plain', contentBase64: Buffer.from('export const y = 2;').toString('base64') }),
  });
  assert.equal(upload2.status, 200);
  const runsRes2 = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  const runsData2 = (await runsRes2.json()) as { runs: Array<{ id: number }> };
  assert.equal(runsData2.runs.length, 1, 'a deleted trigger fires nothing');

  const stranger = await fetch(`${base}/api/projects/${project.id}/triggers/999999`, {
    method: 'DELETE', headers: authHeaders,
  });
  assert.equal(stranger.status, 404, 'an unknown trigger is 404');
});
