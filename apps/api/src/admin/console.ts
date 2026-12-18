import { HttpError } from '../router.js';
import type { DataStore } from '../store/types.js';
import { migrationStatus } from '../store/migrations.js';

/**
 * Scale & Governance, Phase 7 tranche 1: the admin console.
 *
 * A READ-ONLY console over what the platform already records honestly:
 * users (with their live usage aggregates), usage and costs across the whole
 * platform, recorded run failures, and the live schema state. It creates no
 * data of its own and mutates nothing — stated, not hidden.
 *
 * Admin authorization (ADR-021): the `users.role` column that exists since
 * migration 1 marks administrators (`role = 'admin'`); every other user
 * stays `'user'`. Bootstrap: the FIRST user registered on an empty database
 * becomes the administrator (see auth.ts, audited as `user.became_admin`).
 * On a database that already has users nobody is promoted automatically;
 * changing an existing user's role is the RBAC tranche's audited endpoint
 * (src/rbac.ts, POST /api/admin/users/:id/role) — this console itself stays
 * read-only.
 *
 * Honesty policy for the "errors" view: NOVA has no general error log —
 * failures are recorded where they happen. This console surfaces exactly
 * those records: agent runs and workflow runs with status `failed`, plus
 * `schedule.fire` audit rows whose detail says the fire failed. Rejected,
 * stopped and pending runs are deliberate states, not errors, and are not
 * listed here.
 */

/** Pagination caps shared by the list endpoints. */
export const ADMIN_LIMITS = {
  defaultLimit: 50,
  maxLimit: 200,
  defaultOffset: 0,
} as const;

export interface AdminPage {
  limit: number;
  offset: number;
}

/** Parses ?limit and ?offset with honest caps (invalid → defaults, never an error). */
export function parseAdminPage(rawLimit: string | null, rawOffset: string | null): AdminPage {
  const limit = Number(rawLimit);
  const offset = Number(rawOffset);
  return {
    limit: Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), ADMIN_LIMITS.maxLimit) : ADMIN_LIMITS.defaultLimit,
    offset: Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : ADMIN_LIMITS.defaultOffset,
  };
}

/** Whether the user is an administrator (role = 'admin'). */
export async function isAdmin(db: DataStore, userId: number): Promise<boolean> {
  const row = await db.get<{ role: string }>('SELECT role FROM users WHERE id = ?', [userId]);
  return row?.role === 'admin';
}

/** The admin guard: 403 for anyone who is not an administrator. */
export async function requireAdmin(db: DataStore, userId: number): Promise<void> {
  if (!(await isAdmin(db, userId))) {
    throw new HttpError(403, 'Admin access required');
  }
}

/** COUNT()/SUM() come back as strings from Postgres: coerce, never trust. */
function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

// ---------- the overview ----------

export interface AdminOverview {
  users: { total: number; admins: number };
  projects: { total: number };
  usage: { calls: number; tokens_in: number; tokens_out: number; cost_credits: number; avg_latency_ms: number };
  costs: {
    byProvider: Array<{ provider: string; model: string; calls: number; cost_credits: number }>;
    byTask: Array<{ task_kind: string; calls: number; cost_credits: number }>;
  };
  runs: {
    agent_runs: { total: number; failed: number };
    workflow_runs: { total: number; failed: number };
  };
  schedule_failures: number;
  migrations: Awaited<ReturnType<typeof migrationStatus>>;
}

/** Platform-wide totals, straight from the recorded rows. */
export async function adminOverview(db: DataStore): Promise<AdminOverview> {
  const users = await db.get<{ total: number; admins: number }>(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins FROM users"
  );
  const projects = await db.get<{ total: number }>('SELECT COUNT(*) AS total FROM projects');
  const usage = await db.get<{ calls: number; tokens_in: number; tokens_out: number; cost_credits: number; avg_latency_ms: number }>(
    'SELECT COUNT(*) AS calls, COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out, COALESCE(SUM(cost_credits), 0) AS cost_credits, COALESCE(AVG(latency_ms), 0) AS avg_latency_ms FROM usage_events'
  );
  const byProvider = await db.all<{ provider: string; model: string; calls: number; cost_credits: number }>(
    'SELECT provider, model, COUNT(*) AS calls, SUM(cost_credits) AS cost_credits FROM usage_events GROUP BY provider, model ORDER BY SUM(cost_credits) DESC'
  );
  const byTask = await db.all<{ task_kind: string; calls: number; cost_credits: number }>(
    'SELECT task_kind, COUNT(*) AS calls, SUM(cost_credits) AS cost_credits FROM usage_events GROUP BY task_kind ORDER BY SUM(cost_credits) DESC'
  );
  const agentRuns = await db.get<{ total: number; failed: number }>(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM agent_runs"
  );
  const workflowRuns = await db.get<{ total: number; failed: number }>(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed FROM workflow_runs"
  );
  const scheduleFailures = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'schedule.fire' AND detail LIKE '%failed:%'"
  );
  return {
    users: { total: num(users?.total), admins: num(users?.admins) },
    projects: { total: num(projects?.total) },
    usage: {
      calls: num(usage?.calls),
      tokens_in: num(usage?.tokens_in),
      tokens_out: num(usage?.tokens_out),
      cost_credits: num(usage?.cost_credits),
      avg_latency_ms: num(usage?.avg_latency_ms),
    },
    costs: {
      byProvider: byProvider.map((r) => ({ provider: r.provider, model: r.model, calls: num(r.calls), cost_credits: num(r.cost_credits) })),
      byTask: byTask.map((r) => ({ task_kind: r.task_kind, calls: num(r.calls), cost_credits: num(r.cost_credits) })),
    },
    runs: {
      agent_runs: { total: num(agentRuns?.total), failed: num(agentRuns?.failed) },
      workflow_runs: { total: num(workflowRuns?.total), failed: num(workflowRuns?.failed) },
    },
    schedule_failures: num(scheduleFailures?.n),
    migrations: await migrationStatus(db),
  };
}

// ---------- the users view ----------

export interface AdminUserRow {
  id: number;
  email: string;
  name: string;
  role: string;
  credits: number;
  locale: string;
  created_at: string;
  projects: number;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_credits: number;
  last_activity: string | null;
  /** The user's plan name, or null when they have no subscription (tranche 5). */
  plan_name: string | null;
}

/** Every user with their live usage aggregates (LEFT JOIN: a silent user shows zeros). */
export async function adminUsers(db: DataStore, page: AdminPage): Promise<AdminUserRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT u.id, u.email, u.name, u.role, u.credits, u.locale, u.created_at,
            (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS projects,
            COALESCE(us.calls, 0) AS calls,
            COALESCE(us.tokens_in, 0) AS tokens_in,
            COALESCE(us.tokens_out, 0) AS tokens_out,
            COALESCE(us.cost_credits, 0) AS cost_credits,
            us.last_activity,
            pl.name AS plan_name
     FROM users u
     LEFT JOIN (
       SELECT user_id, COUNT(*) AS calls, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
              SUM(cost_credits) AS cost_credits, MAX(created_at) AS last_activity
       FROM usage_events GROUP BY user_id
     ) us ON us.user_id = u.id
     LEFT JOIN plan_subscriptions s ON s.user_id = u.id
     LEFT JOIN plans pl ON pl.id = s.plan_id
     ORDER BY u.id ASC
     LIMIT ? OFFSET ?`,
    [page.limit, page.offset]
  );
  return rows.map((r) => ({
    id: num(r.id),
    email: String(r.email),
    name: String(r.name),
    role: String(r.role),
    credits: num(r.credits),
    locale: String(r.locale),
    created_at: String(r.created_at),
    projects: num(r.projects),
    calls: num(r.calls),
    tokens_in: num(r.tokens_in),
    tokens_out: num(r.tokens_out),
    cost_credits: num(r.cost_credits),
    last_activity: r.last_activity === null || r.last_activity === undefined ? null : String(r.last_activity),
    plan_name: r.plan_name === null || r.plan_name === undefined ? null : String(r.plan_name),
  }));
}

export interface AdminUserDetail {
  user: AdminUserRow;
  byTask: Array<{ task_kind: string; calls: number; cost_credits: number }>;
  recent_agent_runs: Array<Record<string, unknown>>;
  recent_workflow_runs: Array<Record<string, unknown>>;
}

/** One user's profile, task-kind usage and recent runs; 404 for an unknown id. */
export async function adminUserDetail(db: DataStore, userId: number): Promise<AdminUserDetail> {
  const exists = await db.get<{ id: number }>('SELECT id FROM users WHERE id = ?', [userId]);
  if (!exists) throw new HttpError(404, 'User not found');
  const rows = await db.all<Record<string, unknown>>(
    `SELECT u.id, u.email, u.name, u.role, u.credits, u.locale, u.created_at,
            (SELECT COUNT(*) FROM projects p WHERE p.user_id = u.id) AS projects,
            COALESCE(us.calls, 0) AS calls,
            COALESCE(us.tokens_in, 0) AS tokens_in,
            COALESCE(us.tokens_out, 0) AS tokens_out,
            COALESCE(us.cost_credits, 0) AS cost_credits,
            us.last_activity,
            pl.name AS plan_name
     FROM users u
     LEFT JOIN (
       SELECT user_id, COUNT(*) AS calls, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
              SUM(cost_credits) AS cost_credits, MAX(created_at) AS last_activity
       FROM usage_events WHERE user_id = ? GROUP BY user_id
     ) us ON us.user_id = u.id
     LEFT JOIN plan_subscriptions s ON s.user_id = u.id
     LEFT JOIN plans pl ON pl.id = s.plan_id
     WHERE u.id = ?`,
    [userId, userId]
  );
  const r = rows[0];
  if (!r) throw new HttpError(404, 'User not found');
  const user: AdminUserRow = {
    id: num(r.id),
    email: String(r.email),
    name: String(r.name),
    role: String(r.role),
    credits: num(r.credits),
    locale: String(r.locale),
    created_at: String(r.created_at),
    projects: num(r.projects),
    calls: num(r.calls),
    tokens_in: num(r.tokens_in),
    tokens_out: num(r.tokens_out),
    cost_credits: num(r.cost_credits),
    last_activity: r.last_activity === null || r.last_activity === undefined ? null : String(r.last_activity),
    plan_name: r.plan_name === null || r.plan_name === undefined ? null : String(r.plan_name),
  };
  const byTask = await db.all<{ task_kind: string; calls: number; cost_credits: number }>(
    'SELECT task_kind, COUNT(*) AS calls, SUM(cost_credits) AS cost_credits FROM usage_events WHERE user_id = ? GROUP BY task_kind ORDER BY SUM(cost_credits) DESC',
    [userId]
  );
  const recentAgentRuns = await db.all(
    'SELECT id, agent_id, project_id, status, reason, steps_done, credits_spent, created_at, finished_at FROM agent_runs WHERE user_id = ? ORDER BY id DESC LIMIT 10',
    [userId]
  );
  const recentWorkflowRuns = await db.all(
    'SELECT id, workflow_id, project_id, status, reason, steps_done, credits_spent, triggered_by, created_at, finished_at FROM workflow_runs WHERE user_id = ? ORDER BY id DESC LIMIT 10',
    [userId]
  );
  return {
    user,
    byTask: byTask.map((t) => ({ task_kind: t.task_kind, calls: num(t.calls), cost_credits: num(t.cost_credits) })),
    recent_agent_runs: recentAgentRuns,
    recent_workflow_runs: recentWorkflowRuns,
  };
}

// ---------- the errors view ----------

export type AdminErrorKind = 'agent_run' | 'workflow_run' | 'schedule_fire';

export interface AdminErrorRow {
  kind: AdminErrorKind;
  id: number;
  user_id: number;
  project_id: number | null;
  name: string;
  reason: string;
  created_at: string;
}

/**
 * The recorded failures, newest first: failed agent runs, failed workflow
 * runs, and schedule fires whose audit detail says they failed. NOT a
 * general error log (none exists) — only what the platform recorded.
 */
export async function adminErrors(db: DataStore, page: AdminPage): Promise<AdminErrorRow[]> {
  const agent = await db.all<Record<string, unknown>>(
    `SELECT r.id, r.user_id, r.project_id, a.name, r.reason,
            COALESCE(r.finished_at, r.created_at) AS at
     FROM agent_runs r JOIN agents a ON a.id = r.agent_id
     WHERE r.status = 'failed'
     ORDER BY at DESC
     LIMIT ?`,
    [page.limit]
  );
  const workflow = await db.all<Record<string, unknown>>(
    `SELECT r.id, r.user_id, r.project_id, w.name, r.reason,
            COALESCE(r.finished_at, r.created_at) AS at
     FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
     WHERE r.status = 'failed'
     ORDER BY at DESC
     LIMIT ?`,
    [page.limit]
  );
  const scheduleFires = await db.all<Record<string, unknown>>(
    `SELECT id, user_id, detail, created_at AS at
     FROM audit_log
     WHERE action = 'schedule.fire' AND detail LIKE '%failed:%'
     ORDER BY id DESC
     LIMIT ?`,
    [page.limit]
  );
  const rows: AdminErrorRow[] = [
    ...agent.map((r) => ({
      kind: 'agent_run' as const,
      id: num(r.id), user_id: num(r.user_id), project_id: num(r.project_id),
      name: String(r.name), reason: String(r.reason ?? ''), created_at: String(r.at),
    })),
    ...workflow.map((r) => ({
      kind: 'workflow_run' as const,
      id: num(r.id), user_id: num(r.user_id), project_id: num(r.project_id),
      name: String(r.name), reason: String(r.reason ?? ''), created_at: String(r.at),
    })),
    ...scheduleFires.map((r) => ({
      kind: 'schedule_fire' as const,
      id: num(r.id), user_id: num(r.user_id), project_id: null,
      name: 'schedule', reason: String(r.detail ?? ''), created_at: String(r.at),
    })),
  ];
  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return rows.slice(0, page.limit);
}
