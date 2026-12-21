import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import type { DataStore } from '../store/types.js';
import { loadWorkflow, startWorkflowRun } from './runtime.js';

/**
 * Agents & Automation, Phase 6 tranche 4: scheduled tasks.
 *
 * A schedule binds a workflow to a fixed interval: every `intervalMinutes`
 * the workflow runs automatically. This is the same synchronous honesty as
 * triggers — there is no background queue and no worker process; a tick
 * fires due schedules inside whatever context calls it (the server's
 * in-process timer, or the manual /api/scheduler/tick route) and each fired
 * run executes synchronously inside that tick.
 *
 * Honesty policy, in the spirit of the rest of NOVA:
 * - A scheduled run records what started it: workflow_runs.triggered_by =
 *   'schedule', so a scheduled run is never mistaken for a user-started one.
 * - The workflow's own guardrails apply unchanged: its credit budget is
 *   enforced, its first failure stops it, and its approval gate means a
 *   scheduled run starts pending_approval and executes nothing until a
 *   human approves — the schedule cannot approve anything.
 * - A failed fire does not throw and does not retry sooner: the failure is
 *   audited and the schedule still advances (one attempt per interval, win
 *   or lose — a broken schedule does not hammer the gateway every tick).
 * - No catch-up: if the server was down past a schedule's time, the next
 *   tick fires it ONCE and the next run is interval minutes from that
 *   moment. Missed windows are skipped, never backfilled.
 * - The timer lives inside the API process: while the process is down
 *   nothing fires. Fixed intervals only — no cron expressions, no timezone
 *   configuration. An explicit enabled flag (Phase 9, tranche 4) suspends a
 *   schedule without deleting it: a disabled schedule is invisible to the
 *   sweep — never due, never advanced — and its next_run_at is kept, so
 *   re-enabling behaves exactly like recovering from downtime (the next
 *   tick fires it once if overdue, never a backfill). Deletion remains the
 *   permanent off switch.
 */
export const SCHEDULE_LIMITS = {
  /** Maximum schedules per project. */
  maxPerProject: 10,
  /** Fixed-interval bounds, in minutes (5 minutes … one week). */
  minIntervalMinutes: 5,
  maxIntervalMinutes: 10080,
} as const;

/** What a scheduled run records in workflow_runs.triggered_by. */
export const SCHEDULE_TRIGGERED_BY = 'schedule';

/** The timer tick cadence of the in-process scheduler (1 minute). */
export const SCHEDULER_TICK_MS = 60_000;

export interface WorkflowScheduleRecord {
  id: number;
  project_id: number;
  user_id: number;
  workflow_id: number;
  interval_minutes: number;
  last_run_at: string | null;
  next_run_at: string;
  created_at: string;
  /** Whether the sweep may fire it (Phase 9, tranche 4): disabled = downtime. */
  enabled: boolean;
}

/** The storage shape: SQLite/Postgres keep the flag as INTEGER 0/1. */
interface ScheduleDbRow extends Omit<WorkflowScheduleRecord, 'enabled'> {
  enabled: number;
}

function toScheduleRecord(row: ScheduleDbRow): WorkflowScheduleRecord {
  return { ...row, enabled: row.enabled === 1 };
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

// ---------- schedule definitions ----------

export interface CreateScheduleInput {
  workflowId?: unknown;
  intervalMinutes?: unknown;
}

/** Creates a schedule after honest validation (bounds, ownership, caps). */
export async function createWorkflowSchedule(
  db: DataStore,
  userId: number,
  projectId: number,
  input: CreateScheduleInput
): Promise<WorkflowScheduleRecord> {
  if (typeof input.intervalMinutes !== 'number' || !Number.isInteger(input.intervalMinutes)) {
    throw new HttpError(400, 'intervalMinutes must be an integer');
  }
  if (input.intervalMinutes < SCHEDULE_LIMITS.minIntervalMinutes || input.intervalMinutes > SCHEDULE_LIMITS.maxIntervalMinutes) {
    throw new HttpError(
      400,
      `intervalMinutes must be between ${SCHEDULE_LIMITS.minIntervalMinutes} and ${SCHEDULE_LIMITS.maxIntervalMinutes} (a fixed interval — no cron)`
    );
  }
  if (typeof input.workflowId !== 'number' || !Number.isInteger(input.workflowId)) {
    throw new HttpError(400, 'workflowId must be an integer');
  }
  // loadWorkflow enforces ownership (404 for another user's workflow).
  const workflow = await loadWorkflow(db, userId, input.workflowId);
  if (workflow.project_id !== projectId) throw new HttpError(404, 'Workflow not found');

  const existing = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM schedules WHERE project_id = ?', [projectId]);
  if ((existing?.n ?? 0) >= SCHEDULE_LIMITS.maxPerProject) {
    throw new HttpError(400, `at most ${SCHEDULE_LIMITS.maxPerProject} schedules per project`);
  }
  const duplicate = await db.get<{ id: number }>('SELECT id FROM schedules WHERE workflow_id = ?', [workflow.id]);
  if (duplicate) throw new HttpError(400, 'this workflow is already scheduled');

  const createdAt = new Date().toISOString();
  const nextRunAt = new Date(Date.parse(createdAt) + input.intervalMinutes * 60_000).toISOString();
  const res = await db.insert(
    'INSERT INTO schedules (project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
    [projectId, userId, workflow.id, input.intervalMinutes, nextRunAt, createdAt]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'schedule.create',
    `schedule ${res.id}: every ${input.intervalMinutes}m → workflow ${workflow.id} "${workflow.name}"`,
  ]);
  return {
    id: res.id, project_id: projectId, user_id: userId, workflow_id: workflow.id,
    interval_minutes: input.intervalMinutes, last_run_at: null, next_run_at: nextRunAt,
    created_at: createdAt, enabled: true,
  };
}

/** The project's schedules with their workflow names. */
export async function listProjectSchedules(
  db: DataStore,
  projectId: number
): Promise<Array<WorkflowScheduleRecord & { workflow_name: string }>> {
  const rows = await db.all<ScheduleDbRow & { workflow_name: string }>(
    `SELECT s.id, s.project_id, s.user_id, s.workflow_id, s.interval_minutes, s.last_run_at, s.next_run_at, s.created_at, s.enabled, w.name AS workflow_name
     FROM schedules s JOIN workflows w ON w.id = s.workflow_id
     WHERE s.project_id = ? ORDER BY s.id DESC`,
    [projectId]
  );
  return rows.map((row) => ({ ...toScheduleRecord(row), workflow_name: row.workflow_name }));
}

/**
 * Suspends or resumes a schedule without deleting it (Phase 9, tranche 4).
 * Disable is downtime, not deletion: next_run_at is kept untouched, so
 * windows that pass while disabled are skipped exactly like the
 * no-catch-up policy skips downtime, and the first tick after
 * re-enabling fires the schedule once if it is overdue. Ownership like
 * delete (404 for another user's or an unknown id); both actions audited.
 */
export async function setScheduleEnabled(
  db: DataStore,
  userId: number,
  scheduleId: number,
  enabled: boolean
): Promise<WorkflowScheduleRecord> {
  const row = await db.get<ScheduleDbRow>(
    'SELECT id, project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at, enabled FROM schedules WHERE id = ?',
    [scheduleId]
  );
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Schedule not found');
  await db.run('UPDATE schedules SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, row.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, enabled ? 'schedule.enable' : 'schedule.disable',
    `schedule ${row.id} (every ${row.interval_minutes}m → workflow ${row.workflow_id}) ${enabled ? 'enabled' : 'disabled'}`,
  ]);
  return { ...toScheduleRecord(row), enabled };
}

/** Deletes a schedule (ownership enforced; 404 for another user's). */
export async function deleteWorkflowSchedule(db: DataStore, userId: number, scheduleId: number): Promise<void> {
  const row = await db.get<{ id: number; user_id: number; workflow_id: number; interval_minutes: number }>(
    'SELECT id, user_id, workflow_id, interval_minutes FROM schedules WHERE id = ?',
    [scheduleId]
  );
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Schedule not found');
  await db.run('DELETE FROM schedules WHERE id = ?', [row.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'schedule.delete', `schedule ${row.id} (every ${row.interval_minutes}m → workflow ${row.workflow_id}) deleted`,
  ]);
}

// ---------- the sweep ----------

export interface ScheduleSweepResult {
  /** Due schedules the sweep attempted (a disabled schedule is never due). */
  due: number;
  /** Fires that started a run (including runs that then failed mid-pipeline). */
  fired: number;
  /** Fires that could not even start a run (audited and skipped). */
  failed: number;
}

/**
 * Fires every schedule whose next_run_at has passed. Runs execute
 * synchronously inside the caller's tick, and a fire that errors is
 * recorded and skipped, never thrown: a broken schedule must not stop the
 * sweep (or the server's timer) for everyone else. Every attempt — success
 * or failure — advances the schedule, so a broken schedule retries at its
 * NEXT interval, not on every tick.
 */
export async function runDueSchedules(
  db: DataStore,
  gateway: ModelGateway,
  now: Date = new Date()
): Promise<ScheduleSweepResult> {
  const nowIso = now.toISOString();
  const due = await db.all<ScheduleDbRow>(
    'SELECT id, project_id, user_id, workflow_id, interval_minutes, last_run_at, next_run_at, created_at, enabled FROM schedules WHERE next_run_at <= ? AND enabled = 1 ORDER BY next_run_at ASC',
    [nowIso]
  );
  const result: ScheduleSweepResult = { due: due.length, fired: 0, failed: 0 };

  for (const schedule of due) {
    const nextNext = new Date(now.getTime() + schedule.interval_minutes * 60_000).toISOString();
    try {
      const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [schedule.user_id]);
      const language = locale?.locale === 'en' ? 'en' : 'ar';
      const run = await startWorkflowRun(db, gateway, schedule.user_id, schedule.workflow_id, language, SCHEDULE_TRIGGERED_BY);
      result.fired++;
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        schedule.user_id, 'schedule.fire',
        `schedule ${schedule.id} → run ${run.id} (${run.status})`,
      ]);
    } catch (err) {
      // A broken schedule is recorded honestly and skipped — and still
      // advances, so it does not retry on every tick.
      result.failed++;
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        schedule.user_id, 'schedule.fire',
        `schedule ${schedule.id} failed: ${err instanceof Error ? err.message.slice(0, 160) : 'unknown error'}`,
      ]);
    } finally {
      await db.run('UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?', [nowIso, nextNext, schedule.id]);
    }
  }
  return result;
}

/**
 * The in-process timer: every tick runs the sweep. The interval is
 * unref'd so it never keeps the process alive (tests and CLI one-shots
 * exit cleanly), and an in-flight guard means a slow sweep is never
 * piled on top of by the next tick — ticks are skipped, never queued.
 */
export function startSchedulerTimer(
  db: DataStore,
  gateway: ModelGateway,
  tickMs: number = SCHEDULER_TICK_MS
): NodeJS.Timeout {
  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    runDueSchedules(db, gateway).catch(() => { /* audited inside the sweep; the timer must survive */ }).finally(() => { sweeping = false; });
  }, tickMs);
  timer.unref?.();
  return timer;
}
