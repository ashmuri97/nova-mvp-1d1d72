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
import { createWorkflow, listWorkflowRuns } from '../src/workflows/runtime.js';
import {
  createWorkflowSchedule, listProjectSchedules, deleteWorkflowSchedule, setScheduleEnabled, runDueSchedules,
  startSchedulerTimer,
} from '../src/workflows/schedules.js';

/**
 * Agents & Automation, tranche 4: scheduled tasks (Phase 6).
 *
 * Coverage: schedule-definition validation (interval bounds, workflow
 * owned and in the same project, the per-project cap, one schedule per
 * workflow), the sweep firing only schedules that are actually due with
 * the run recording what fired it (triggered_by = 'schedule'), failed
 * fires never throwing and still advancing (one attempt per interval),
 * the approval gate applying to scheduled runs unchanged (the schedule
 * cannot approve), no catch-up for missed windows, the in-process timer,
 * migration 10 (CHECK bounds + UNIQUE + FK) — plus one HTTP deployment
 * test where a real tick fires a real scheduled run. No live provider is
 * exercised.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-schedules-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع الجدولة']);
  return { userId: user.id, projectId: res.id };
}

function okCompletion(text: string, cost = 0.08): CompletionResult {
  return { text, provider: 'stub', model: 'stub-schedule-model', tokensIn: 100, tokensOut: 200, costCredits: cost, latencyMs: 4 };
}

function stubGateway(): ModelGateway {
  const model: ModelInfo = {
    id: 'stub-schedule-model',
    displayName: 'Stub schedule model',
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

test('schedule definitions validate honestly: interval bounds, ownership, cap, duplicates', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-def@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مجدول');

  await assert.rejects(() => createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id }), /intervalMinutes must be an integer/);
  await assert.rejects(() => createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 4 }), /between 5 and 10080/);
  await assert.rejects(() => createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 10081 }), /between 5 and 10080/);
  await assert.rejects(() => createWorkflowSchedule(db, userId, projectId, { intervalMinutes: 60 }), /workflowId must be an integer/);
  await assert.rejects(() => createWorkflowSchedule(db, userId, projectId, { workflowId: 999999, intervalMinutes: 60 }), /Workflow not found/);

  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 60 });
  assert.equal(schedule.interval_minutes, 60);
  assert.equal(schedule.workflow_id, wf.id);
  assert.equal(schedule.last_run_at, null, 'a new schedule has never run');
  assert.ok(Date.parse(schedule.next_run_at) > Date.now(), 'the first run is one interval away, never immediate');

  await assert.rejects(
    () => createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 30 }),
    /already scheduled/
  );

  const listed = await listProjectSchedules(db, projectId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].workflow_name, 'مسار مجدول');

  // The per-project cap is enforced: one schedule per workflow, so ten
  // workflows fill the project to the cap of 10, and the 11th is refused.
  for (let i = 0; i < 9; i++) {
    const w = await simpleWorkflow(db, userId, projectId, 'مسار إضافي ' + i);
    await createWorkflowSchedule(db, userId, projectId, { workflowId: w.id, intervalMinutes: 1440 });
  }
  const eleventh = await simpleWorkflow(db, userId, projectId, 'مسار حادي عشر');
  await assert.rejects(
    () => createWorkflowSchedule(db, userId, projectId, { workflowId: eleventh.id, intervalMinutes: 1440 }),
    /at most 10 schedules per project/
  );

  // Ownership: another user cannot delete.
  const stranger = await registerUser(db, 'sched-other@nova.test', 'password123', 'غريب');
  await assert.rejects(() => deleteWorkflowSchedule(db, stranger.id, schedule.id), /Schedule not found/);

  const audit = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'schedule.create'");
  assert.equal(audit.length, 10);
  assert.ok(audit[0].detail.includes('60m'));

  await deleteWorkflowSchedule(db, userId, schedule.id);
  const afterDelete = await listProjectSchedules(db, projectId);
  assert.equal(afterDelete.length, 9, 'deletion removes the schedule');
  const delAudit = await db.all("SELECT action FROM audit_log WHERE action = 'schedule.delete'");
  assert.equal(delAudit.length, 1);
});

// ---------- the sweep ----------

test('the sweep fires only schedules that are due, and records what fired the run', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-fire@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مستحق');
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 5 });

  // Not due yet: the sweep fires nothing.
  const early = await runDueSchedules(db, stubGateway());
  assert.equal(early.due, 0, 'a schedule fires only when its time has come');
  assert.equal((await listWorkflowRuns(db, userId, wf.id)).length, 0);

  // Six minutes later it is due: the run executes synchronously inside the
  // sweep, records triggered_by = 'schedule', costs real credits, and the
  // schedule advances by one full interval from the (fabricated) now.
  const later = new Date(Date.parse(schedule.next_run_at) + 60_000);
  const sweep = await runDueSchedules(db, stubGateway(), later);
  assert.equal(sweep.due, 1);
  assert.equal(sweep.fired, 1);
  assert.equal(sweep.failed, 0);

  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1, 'the due schedule fired the workflow');
  assert.equal(runs[0].status, 'completed', 'the run executed synchronously within the sweep');
  assert.equal(runs[0].triggered_by, 'schedule', 'the run records what fired it');

  const usage = await db.all<{ task_kind: string }>('SELECT task_kind FROM usage_events WHERE user_id = ? ORDER BY id', [userId]);
  assert.deepEqual(usage.map((u) => u.task_kind), ['workflow_chat'], 'the scheduled run cost real credits');

  const fire = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'schedule.fire'");
  assert.equal(fire.length, 1);
  assert.ok(fire[0].detail.includes('completed'));

  const updated = await listProjectSchedules(db, projectId);
  assert.equal(updated[0].last_run_at, later.toISOString(), 'the sweep records when the schedule last ran');
  assert.equal(updated[0].next_run_at, new Date(later.getTime() + 5 * 60_000).toISOString(), 'the next run is one interval away');

  // The advanced schedule is not due again at the same moment.
  const again = await runDueSchedules(db, stubGateway(), later);
  assert.equal(again.due, 0, 'one fire per interval — the sweep does not hammer');
  assert.equal((await listWorkflowRuns(db, userId, wf.id)).length, 1);
});

test('the approval gate applies to scheduled runs — the schedule cannot approve', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-gate@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار مسوَّر', true);
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 5 });

  const later = new Date(Date.parse(schedule.next_run_at) + 1_000);
  await runDueSchedules(db, stubGateway(), later);
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'pending_approval', 'a gated scheduled run waits for a human');
  assert.equal(runs[0].triggered_by, 'schedule');
  const usage = await db.all('SELECT id FROM usage_events WHERE user_id = ?', [userId]);
  assert.equal(usage.length, 0, 'nothing executed before approval');
});

test('a failed fire never throws and still advances — one attempt per interval', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-broken@nova.test');

  // A mid-pipeline failure (analysis with no files) still STARTS the run:
  // the sweep counts it fired, the run is recorded failed, and the
  // schedule advances regardless.
  const failing = await createWorkflow(db, userId, projectId, {
    name: 'يفشل عند الجدولة',
    steps: [{ tool: 'analysis', input: {} }],
    maxCredits: 1,
  });
  const failingSchedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: failing.id, intervalMinutes: 5 });
  const later1 = new Date(Date.parse(failingSchedule.next_run_at) + 1_000);
  const sweep1 = await runDueSchedules(db, stubGateway(), later1);
  assert.equal(sweep1.fired, 1);
  const failedRuns = await listWorkflowRuns(db, userId, failing.id);
  assert.equal(failedRuns[0].status, 'failed', 'the run failed honestly (no files to analyze)');
  assert.equal(failedRuns[0].triggered_by, 'schedule');

  // A fire that cannot even start (a hand-corrupted row: user A's schedule
  // pointing at user B's workflow — ownership refuses it) does not throw
  // from the sweep: the failure is audited and the schedule still advances.
  const other = await seededProject(db, 'sched-broken-other@nova.test');
  const otherWf = await simpleWorkflow(db, other.userId, other.projectId, 'مسار الغريب');
  await db.run(
    'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
    [projectId, userId, otherWf.id, 5, new Date(Date.now() - 60_000).toISOString(), new Date().toISOString()]
  );
  const sweep2 = await runDueSchedules(db, stubGateway());
  assert.equal(sweep2.failed, 1, 'the unstartable fire is counted failed, not thrown');
  const fire = await db.all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'schedule.fire' AND detail LIKE '%failed:%'");
  assert.equal(fire.length, 1, 'the failed fire is audited as-is');
  const corrupted = await db.all<{ user_id: number; workflow_id: number; next_run_at: string }>(
    'SELECT user_id, workflow_id, next_run_at FROM schedules WHERE workflow_id = ?', [otherWf.id]
  );
  assert.ok(Date.parse(corrupted[0].next_run_at) > Date.now(), 'the broken schedule still advances — it does not retry every tick');

  // Orphan schedules are schema-impossible: the foreign key refuses the row.
  await assert.rejects(
    () => db.run(
      'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
      [projectId, userId, 999999, 5, new Date().toISOString(), new Date().toISOString()]
    ),
    /FOREIGN KEY/
  );
});

test('no catch-up: a long-missed schedule fires once, never per missed window', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-catchup@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار يومي');
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 1440 });

  // Three days of downtime: the next tick fires ONCE, and the following
  // run is one day from the recovery moment — not backfilled.
  const recovery = new Date(Date.parse(schedule.next_run_at) + 3 * 24 * 60 * 60_000);
  const sweep = await runDueSchedules(db, stubGateway(), recovery);
  assert.equal(sweep.due, 1);
  assert.equal(sweep.fired, 1);
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1, 'one missed window = one run, not three');
  const updated = await listProjectSchedules(db, projectId);
  assert.equal(updated[0].next_run_at, new Date(recovery.getTime() + 1440 * 60_000).toISOString());
});

test('the in-process timer fires due schedules on its own ticks', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-timer@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار المؤقت');
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 5 });
  // Force it due right now.
  await db.run('UPDATE schedules SET next_run_at = ? WHERE id = ?', [new Date(Date.now() - 60_000).toISOString(), schedule.id]);

  const timer = startSchedulerTimer(db, stubGateway(), 20);
  try {
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const runs = await listWorkflowRuns(db, userId, wf.id);
      if (runs.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const runs = await listWorkflowRuns(db, userId, wf.id);
    assert.equal(runs.length, 1, 'the timer fired the due schedule without any request');
    assert.equal(runs[0].triggered_by, 'schedule');
    assert.equal(runs[0].status, 'completed');
  } finally {
    clearInterval(timer);
  }
});

// ---------- enable/disable (Phase 9, tranche 4) ----------

test('disable suspends a schedule honestly: invisible to the sweep, never advanced, one fire after re-enabling', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'sched-toggle@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار متوقف');
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 5 });
  assert.equal(schedule.enabled, true, 'a new schedule is enabled by default');

  // Ownership like delete: a stranger and an unknown id both answer 404.
  const stranger = await registerUser(db, 'sched-toggle-other@nova.test', 'password123', 'غريب');
  await assert.rejects(() => setScheduleEnabled(db, stranger.id, schedule.id, false), /Schedule not found/);
  await assert.rejects(() => setScheduleEnabled(db, userId, 999999, false), /Schedule not found/);

  const disabled = await setScheduleEnabled(db, userId, schedule.id, false);
  assert.equal(disabled.enabled, false);

  // Three days overdue BUT disabled: the sweep does not even see it — not
  // due, not fired, and NOT advanced (disable is downtime, not deletion).
  const overdue = new Date(Date.parse(schedule.next_run_at) + 3 * 24 * 60 * 60_000);
  const frozen = await runDueSchedules(db, stubGateway(), overdue);
  assert.equal(frozen.due, 0, 'a disabled schedule is never due');
  assert.equal(frozen.fired, 0);
  assert.equal((await listWorkflowRuns(db, userId, wf.id)).length, 0);
  const still = (await listProjectSchedules(db, projectId))[0];
  assert.equal(still.enabled, false);
  assert.equal(still.last_run_at, null, 'a disabled schedule does not advance');
  assert.equal(still.next_run_at, schedule.next_run_at, 'next_run_at is kept while disabled');

  // Re-enabling after three missed days fires ONCE (no catch-up through
  // the disabled period) and advances from that moment.
  await setScheduleEnabled(db, userId, schedule.id, true);
  const sweep = await runDueSchedules(db, stubGateway(), overdue);
  assert.equal(sweep.due, 1);
  assert.equal(sweep.fired, 1);
  const runs = await listWorkflowRuns(db, userId, wf.id);
  assert.equal(runs.length, 1, 'one fire after re-enabling — never a backfill');
  const after = (await listProjectSchedules(db, projectId))[0];
  assert.equal(after.enabled, true);
  assert.equal(after.last_run_at, overdue.toISOString());
  assert.equal(after.next_run_at, new Date(overdue.getTime() + 5 * 60_000).toISOString());

  const toggleAudit = await db.all<{ action: string }>(
    "SELECT action FROM audit_log WHERE action IN ('schedule.enable', 'schedule.disable') ORDER BY id"
  );
  assert.deepEqual(toggleAudit.map((a) => a.action), ['schedule.disable', 'schedule.enable']);
});

// ---------- migration ----------

test('migration 10 (workflow-schedules) registers, lands in the ledger, and enforces its constraints', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(10));
  assert.ok(versions.indexOf(10) > versions.indexOf(9), 'migration 10 follows 9');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.ok(status.applied.some((m) => m.version === 10 && m.name === 'workflow-schedules'), 'version 10 is applied and named');
  const table = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schedules'");
  assert.equal(table.length, 1);

  const { userId, projectId } = await seededProject(db, 'sched-mig@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار القيود');
  // UNIQUE(workflow_id): a second schedule for the same workflow is refused.
  await db.run(
    'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
    [projectId, userId, wf.id, 60, new Date().toISOString(), new Date().toISOString()]
  );
  await assert.rejects(
    () => db.run(
      'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
      [projectId, userId, wf.id, 60, new Date().toISOString(), new Date().toISOString()]
    ),
    /UNIQUE/
  );
  // CHECK: the interval bounds hold even for hand-written rows.
  await assert.rejects(
    () => db.run(
      'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
      [projectId, userId, wf.id, 2, new Date().toISOString(), new Date().toISOString()]
    ),
    /CHECK/
  );
});

test('migration 16 (schedule-enabled-flag) registers, lands in the ledger, and adds the column with enabled default', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(16));
  assert.ok(versions.indexOf(16) > versions.indexOf(15), 'migration 16 follows 15');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.ok(status.applied.some((m) => m.version === 16 && m.name === 'schedule-enabled-flag'), 'version 16 is applied and named');
  const cols = await db.all<{ name: string }>('PRAGMA table_info(schedules)');
  assert.ok(cols.some((c) => c.name === 'enabled'), 'the enabled column exists');

  const { userId, projectId } = await seededProject(db, 'sched-mig16@nova.test');
  const wf = await simpleWorkflow(db, userId, projectId, 'مسار التفعيل');
  const schedule = await createWorkflowSchedule(db, userId, projectId, { workflowId: wf.id, intervalMinutes: 60 });
  assert.equal(schedule.enabled, true, 'the column default converges new rows to enabled');
  // The flag is a real storage state, not a derived one.
  await db.run('UPDATE schedules SET enabled = 0 WHERE id = ?', [schedule.id]);
  const listed = await listProjectSchedules(db, projectId);
  assert.equal(listed[0].enabled, false, 'the stored 0 surfaces as disabled');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-schedules-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('schedule endpoints over HTTP: create, tick fires nothing early, a real due schedule runs, delete, ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/schedules`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workflowId: 1, intervalMinutes: 60 }),
  });
  assert.equal(unauth.status, 401, 'creating a schedule requires a session');
  const unauthTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST' });
  assert.equal(unauthTick.status, 401, 'the manual tick requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `schedules-http-${Date.now()}@nova.test`, password: 'password-123', name: 'منسّق' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الجدولة' }),
  });
  const project = (await proj.json()) as { id: number };

  const wfRes = await fetch(`${base}/api/projects/${project.id}/workflows`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'مسار مجدول عبر HTTP', steps: [{ tool: 'code', input: { code: '2 + 2' } }], maxCredits: 0 }),
  });
  const { workflow } = (await wfRes.json()) as { workflow: { id: number } };

  const badInterval = await fetch(`${base}/api/projects/${project.id}/schedules`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ workflowId: workflow.id, intervalMinutes: 3 }),
  });
  assert.equal(badInterval.status, 400, 'an out-of-bounds interval is refused');

  const created = await fetch(`${base}/api/projects/${project.id}/schedules`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ workflowId: workflow.id, intervalMinutes: 5 }),
  });
  assert.equal(created.status, 200);
  const { schedule } = (await created.json()) as { schedule: { id: number; interval_minutes: number } };
  assert.equal(schedule.interval_minutes, 5);

  const listed = await fetch(`${base}/api/projects/${project.id}/schedules`, { headers: authHeaders });
  const listedData = (await listed.json()) as { schedules: Array<{ id: number }> };
  assert.equal(listedData.schedules.length, 1);

  // A tick fires nothing that is not due: the schedule runs in five
  // minutes, and no user can make anything run early.
  const earlyTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST', headers: authHeaders });
  assert.equal(earlyTick.status, 200);
  const earlyData = (await earlyTick.json()) as { tick: { due: number; fired: number } };
  assert.equal(earlyData.tick.due, 0, 'the tick never fires a schedule early');
  const earlyRuns = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  assert.equal(((await earlyRuns.json()) as { runs: unknown[] }).runs.length, 0);

  // Force the schedule due (as downtime would), then the same tick fires
  // a real run — synchronously inside the request, code step needs no model.
  const dbHandle = openDatabase(process.env.NOVA_DB_PATH as string);
  await dbHandle.run('UPDATE schedules SET next_run_at = ? WHERE id = ?', [new Date(Date.now() - 60_000).toISOString(), schedule.id]);
  const dueTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST', headers: authHeaders });
  assert.equal(dueTick.status, 200);
  const dueData = (await dueTick.json()) as { tick: { due: number; fired: number; failed: number } };
  assert.equal(dueData.tick.fired, 1, 'the due schedule fired');

  const runsRes = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  const runsData = (await runsRes.json()) as { runs: Array<{ status: string; triggered_by: string | null }> };
  assert.equal(runsData.runs.length, 1, 'the tick fired exactly one run');
  assert.equal(runsData.runs[0].status, 'completed');
  assert.equal(runsData.runs[0].triggered_by, 'schedule');

  // Phase 9, tranche 4 over HTTP: disable makes the schedule invisible to
  // the tick (not due even when overdue), and re-enabling fires the kept
  // overdue window exactly once — the pause behaved like downtime.
  const disabledRes = await fetch(`${base}/api/projects/${project.id}/schedules/${schedule.id}/disable`, { method: 'POST', headers: authHeaders });
  assert.equal(disabledRes.status, 200);
  assert.equal(((await disabledRes.json()) as { schedule: { enabled: boolean } }).schedule.enabled, false);
  await dbHandle.run('UPDATE schedules SET next_run_at = ? WHERE id = ?', [new Date(Date.now() - 60_000).toISOString(), schedule.id]);
  const pausedTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST', headers: authHeaders });
  const pausedData = (await pausedTick.json()) as { tick: { due: number; fired: number } };
  assert.equal(pausedData.tick.due, 0, 'a disabled schedule is invisible to the tick');
  const midRuns = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  assert.equal(((await midRuns.json()) as { runs: unknown[] }).runs.length, 1, 'nothing fired while disabled');

  const unknownToggle = await fetch(`${base}/api/projects/${project.id}/schedules/999999/disable`, { method: 'POST', headers: authHeaders });
  assert.equal(unknownToggle.status, 404, 'toggling an unknown schedule is 404');

  const enabledRes = await fetch(`${base}/api/projects/${project.id}/schedules/${schedule.id}/enable`, { method: 'POST', headers: authHeaders });
  assert.equal(enabledRes.status, 200);
  assert.equal(((await enabledRes.json()) as { schedule: { enabled: boolean } }).schedule.enabled, true);
  const resumedTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST', headers: authHeaders });
  const resumedData = (await resumedTick.json()) as { tick: { fired: number } };
  assert.equal(resumedData.tick.fired, 1, 're-enabling fires the overdue schedule once');
  const resumedRuns = await fetch(`${base}/api/workflows/${workflow.id}/runs`, { headers: authHeaders });
  assert.equal(((await resumedRuns.json()) as { runs: unknown[] }).runs.length, 2, 'exactly one more run after re-enabling');

  const delRes = await fetch(`${base}/api/projects/${project.id}/schedules/${schedule.id}`, {
    method: 'DELETE', headers: authHeaders,
  });
  assert.equal(delRes.status, 200);
  const stranger = await fetch(`${base}/api/projects/${project.id}/schedules/999999`, {
    method: 'DELETE', headers: authHeaders,
  });
  assert.equal(stranger.status, 404, 'an unknown schedule is 404');

  // After deletion the same tick fires nothing.
  const finalTick = await fetch(`${base}/api/scheduler/tick`, { method: 'POST', headers: authHeaders });
  const finalData = (await finalTick.json()) as { tick: { due: number } };
  assert.equal(finalData.tick.due, 0, 'a deleted schedule fires nothing');
});
