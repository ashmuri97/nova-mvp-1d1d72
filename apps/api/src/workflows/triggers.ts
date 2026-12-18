import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import type { DataStore } from '../store/types.js';
import { loadWorkflow, startWorkflowRun } from './runtime.js';

/**
 * Agents & Automation, Phase 6 tranche 3: workflow triggers.
 *
 * A trigger binds an INTERNAL project event to a workflow: when the event
 * happens, the workflow runs automatically. The events are the real
 * completion points of the project's own actions — a file upload, a commit,
 * a finished analysis / test generation / review — dispatched at the route
 * layer (after the action succeeded), never inside the services themselves,
 * so a workflow's own tool steps never re-fire triggers and no recursion is
 * possible by design.
 *
 * Honesty policy, in the spirit of the rest of NOVA:
 * - Dispatch is synchronous inside the HTTP request that caused the event:
 *   the triggering request holds open while the triggered workflow runs
 *   (same synchronous honesty as agent and workflow execution — no
 *   background queue exists). A triggered run therefore costs real credits
 *   and real time inside someone else's request; that is stated, not hidden.
 * - Dispatch NEVER fails the triggering request: a trigger that errors (an
 *   unknown workflow, a crashed run) is recorded in the audit log and the
 *   next trigger still fires.
 * - The workflow's own guardrails apply unchanged: its credit budget is
 *   enforced, its first failure stops it, and its approval gate means a
 *   triggered run starts pending_approval and executes nothing until a
 *   human approves — the trigger cannot approve anything.
 * - Every fired run records what started it (workflow_runs.triggered_by),
 *   so a triggered run is never mistaken for a user-started one.
 * - There is no cooldown, deduplication or rate limit: EVERY matching event
 *   fires a run. Uploading ten files fires ten runs, each bounded by its
 *   own budget and its own approval gate — the designed guardrail is the
 *   gate, not silent suppression. No external webhooks yet (the integrations
 *   hub is a later tranche); these events are internal to the project.
 */
export const TRIGGER_EVENTS = [
  'file_uploaded',
  'commit_created',
  'analysis_completed',
  'tests_completed',
  'review_completed',
] as const;
export type TriggerEvent = (typeof TRIGGER_EVENTS)[number];

export const TRIGGER_LIMITS = {
  /** Maximum triggers per project. */
  maxPerProject: 10,
} as const;

export interface WorkflowTriggerRecord {
  id: number;
  project_id: number;
  user_id: number;
  workflow_id: number;
  event: TriggerEvent;
  created_at: string;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

// ---------- trigger definitions ----------

export interface CreateTriggerInput {
  workflowId?: unknown;
  event?: unknown;
}

/** Creates a trigger after honest validation (event known, workflow owned). */
export async function createWorkflowTrigger(
  db: DataStore,
  userId: number,
  projectId: number,
  input: CreateTriggerInput
): Promise<WorkflowTriggerRecord> {
  const event = asString(input.event);
  if (!event || !(TRIGGER_EVENTS as readonly string[]).includes(event)) {
    throw new HttpError(400, `unknown event "${event ?? ''}" — allowed: ${TRIGGER_EVENTS.join(' | ')}`);
  }
  if (typeof input.workflowId !== 'number' || !Number.isInteger(input.workflowId)) {
    throw new HttpError(400, 'workflowId must be an integer');
  }
  // loadWorkflow enforces ownership (404 for another user's workflow).
  const workflow = await loadWorkflow(db, userId, input.workflowId);
  if (workflow.project_id !== projectId) throw new HttpError(404, 'Workflow not found');

  const existing = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM triggers WHERE project_id = ?', [projectId]);
  if ((existing?.n ?? 0) >= TRIGGER_LIMITS.maxPerProject) {
    throw new HttpError(400, `at most ${TRIGGER_LIMITS.maxPerProject} triggers per project`);
  }
  const duplicate = await db.get('SELECT id FROM triggers WHERE workflow_id = ? AND event = ?', [workflow.id, event]);
  if (duplicate) throw new HttpError(400, 'this workflow already has a trigger for this event');

  const createdAt = new Date().toISOString();
  const res = await db.insert(
    'INSERT INTO triggers (project_id, user_id, workflow_id, event, created_at) VALUES (?, ?, ?, ?, ?)',
    [projectId, userId, workflow.id, event, createdAt]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'trigger.create',
    `trigger ${res.id}: event "${event}" → workflow ${workflow.id} "${workflow.name}"`,
  ]);
  return {
    id: res.id, project_id: projectId, user_id: userId, workflow_id: workflow.id,
    event: event as TriggerEvent, created_at: createdAt,
  };
}

/** The project's triggers with their workflow names. */
export async function listProjectTriggers(
  db: DataStore,
  projectId: number
): Promise<Array<WorkflowTriggerRecord & { workflow_name: string }>> {
  const rows = await db.all<WorkflowTriggerRecord & { workflow_name: string }>(
    `SELECT t.id, t.project_id, t.user_id, t.workflow_id, t.event, t.created_at, w.name AS workflow_name
     FROM triggers t JOIN workflows w ON w.id = t.workflow_id
     WHERE t.project_id = ? ORDER BY t.id DESC`,
    [projectId]
  );
  return rows;
}

/** Deletes a trigger (ownership enforced; 404 for another user's). */
export async function deleteWorkflowTrigger(db: DataStore, userId: number, triggerId: number): Promise<void> {
  const row = await db.get<{ id: number; user_id: number; event: string; workflow_id: number }>(
    'SELECT id, user_id, event, workflow_id FROM triggers WHERE id = ?',
    [triggerId]
  );
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Trigger not found');
  await db.run('DELETE FROM triggers WHERE id = ?', [row.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'trigger.delete', `trigger ${row.id} (event "${row.event}" → workflow ${row.workflow_id}) deleted`,
  ]);
}

// ---------- dispatch ----------

/**
 * Fires every trigger bound to (project, event). Runs execute synchronously
 * inside the caller's request — the request that caused the event — and a
 * failed trigger is recorded and skipped, never thrown: dispatch must not
 * fail the action that fired it.
 */
export async function dispatchProjectEvent(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  event: TriggerEvent
): Promise<void> {
  const triggers = await db.all<{ id: number; workflow_id: number }>(
    'SELECT id, workflow_id FROM triggers WHERE project_id = ? AND event = ? ORDER BY id ASC',
    [projectId, event]
  );
  if (triggers.length === 0) return;

  // The triggered runs answer in the workflow owner's request language, read
  // once here (the dispatcher and the owner are the same user in this
  // single-user-per-project deployment).
  const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [userId]);
  const language = locale?.locale === 'en' ? 'en' : 'ar';

  for (const trigger of triggers) {
    try {
      const run = await startWorkflowRun(db, gateway, userId, trigger.workflow_id, language, event);
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        userId, 'trigger.fire',
        `trigger ${trigger.id} event "${event}" → run ${run.id} (${run.status})`,
      ]);
    } catch (err) {
      // A broken trigger is recorded honestly and skipped — the action that
      // caused the event still succeeds.
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        userId, 'trigger.fire',
        `trigger ${trigger.id} event "${event}" failed: ${err instanceof Error ? err.message.slice(0, 160) : 'unknown error'}`,
      ]);
    }
  }
}
