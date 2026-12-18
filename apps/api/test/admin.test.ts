import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { HttpError } from '../src/router.js';
import type { DataStore } from '../src/store/types.js';
import {
  isAdmin, requireAdmin, parseAdminPage, adminOverview, adminUsers, adminUserDetail, adminErrors,
} from '../src/admin/console.js';

/**
 * Scale & Governance, tranche 1: the admin console (Phase 7).
 *
 * Coverage: the admin bootstrap (the FIRST user registered on an empty
 * database becomes the platform's administrator, audited; everyone after
 * stays a plain user), the 403 guard for non-admins, honest pagination caps,
 * the overview's aggregates computed straight from the recorded rows, the
 * per-user view with live usage aggregates, the errors view surfacing
 * exactly the recorded failures (failed agent/workflow runs and failed
 * schedule fires — NOT a general error log), and one HTTP deployment test
 * proving the admin routes answer 401/403/200 honestly.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-admin-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

// ---------- seed helpers (direct rows: the console reads what exists) ----------

async function seedProject(db: DataStore, userId: number, name: string): Promise<number> {
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [userId, name]);
  return res.id;
}

async function seedUsage(db: DataStore, userId: number, taskKind: string, cost: number, latency: number, createdAt: string): Promise<void> {
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [userId, 'stub', 'stub-model', taskKind, 100, 50, cost, latency, createdAt]
  );
}

async function seedAgentRun(db: DataStore, userId: number, projectId: number, status: string, reason: string, createdAt: string): Promise<number> {
  const agent = await db.insert(
    'INSERT INTO agents (project_id, user_id, name, goal, tools, max_steps, max_credits, require_approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [projectId, userId, 'عامل الفحص', 'يفحص المشروع', '[]', 3, 2, 0, createdAt]
  );
  const run = await db.insert(
    'INSERT INTO agent_runs (agent_id, user_id, project_id, status, final, reason, steps_done, credits_spent, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [agent.id, userId, projectId, status, '', reason, 1, 0.5, createdAt, createdAt]
  );
  return run.id;
}

async function seedWorkflowRun(db: DataStore, userId: number, projectId: number, status: string, reason: string, createdAt: string): Promise<number> {
  const workflow = await db.insert(
    'INSERT INTO workflows (project_id, user_id, name, description, steps, max_credits, require_approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [projectId, userId, 'مسار التقرير', '', '[]', 2, 0, createdAt]
  );
  const run = await db.insert(
    'INSERT INTO workflow_runs (workflow_id, user_id, project_id, status, reason, steps_done, credits_spent, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [workflow.id, userId, projectId, status, reason, 1, 0.25, createdAt, createdAt]
  );
  return run.id;
}

async function seedScheduleFire(db: DataStore, userId: number, detail: string, createdAt: string): Promise<void> {
  await db.run('INSERT INTO audit_log (user_id, action, detail, created_at) VALUES (?, ?, ?, ?)', [userId, 'schedule.fire', detail, createdAt]);
}

// ---------- the admin model ----------

test('the first registered user bootstraps as admin; everyone after stays a plain user', async () => {
  const db = freshDb();
  const first = await registerUser(db, 'admin-root@nova.test', 'password123', 'المؤسس');
  const second = await registerUser(db, 'admin-plain@nova.test', 'password123', 'مستخدم');
  assert.equal(first.role, 'admin', 'the first user on an empty database bootstraps as admin');
  assert.equal(second.role, 'user', 'the second registration changes nothing');
  assert.equal(await isAdmin(db, first.id), true);
  assert.equal(await isAdmin(db, second.id), false);

  const bootstrap = await db.all<{ user_id: number; detail: string }>(
    "SELECT user_id, detail FROM audit_log WHERE action = 'user.became_admin'"
  );
  assert.equal(bootstrap.length, 1, 'the bootstrap is audited exactly once');
  assert.equal(bootstrap[0].user_id, first.id);
  assert.match(bootstrap[0].detail, /first administrator/);

  // A second fresh database bootstraps independently.
  const other = freshDb();
  const otherFirst = await registerUser(other, 'other-root@nova.test', 'password123', 'مؤسس ثانٍ');
  assert.equal(otherFirst.role, 'admin');
});

test('requireAdmin admits admins and refuses everyone else with 403', async () => {
  const db = freshDb();
  const admin = await registerUser(db, 'guard-admin@nova.test', 'password123', 'مدير');
  const plain = await registerUser(db, 'guard-plain@nova.test', 'password123', 'مستخدم');
  await requireAdmin(db, admin.id); // no throw
  await assert.rejects(
    () => requireAdmin(db, plain.id),
    (err: unknown) => err instanceof HttpError && err.status === 403 && /Admin access required/.test(err.message)
  );
  assert.equal(await isAdmin(db, 999999), false, 'an unknown id is nobody');
});

test('parseAdminPage caps honestly (invalid input falls back, never errors)', async () => {
  assert.deepEqual(parseAdminPage(null, null), { limit: 50, offset: 0 });
  assert.deepEqual(parseAdminPage('', ''), { limit: 50, offset: 0 });
  assert.deepEqual(parseAdminPage('abc', 'xyz'), { limit: 50, offset: 0 });
  assert.deepEqual(parseAdminPage('500', '0'), { limit: 200, offset: 0 }, 'limit is capped at 200');
  assert.deepEqual(parseAdminPage('0', '-4'), { limit: 50, offset: 0 }, 'zero/negative fall back');
  assert.deepEqual(parseAdminPage('7', '13'), { limit: 7, offset: 13 });
});

// ---------- the views ----------

async function seededPlatform(): Promise<{ db: DataStore; adminId: number; userId: number; projectId: number }> {
  const db = freshDb();
  const admin = await registerUser(db, 'seed-admin@nova.test', 'password123', 'مدير');
  const user = await registerUser(db, 'seed-user@nova.test', 'password123', 'مستخدم');
  const adminProject = await seedProject(db, admin.id, 'مشروع الإدارة');
  const userProject = await seedProject(db, user.id, 'مشروع المستخدم');
  await seedProject(db, user.id, 'مشروع ثانٍ');
  await seedUsage(db, user.id, 'simple_qa', 1.5, 120, '2026-01-02T10:00:00.000Z');
  await seedUsage(db, user.id, 'code_execution', 0, 40, '2026-01-02T11:00:00.000Z');
  await seedUsage(db, admin.id, 'planning', 2.25, 80, '2026-01-03T09:30:00.000Z');
  await seedAgentRun(db, user.id, userProject, 'failed', 'step 2 (chat) failed: gateway empty', '2026-01-03T12:00:00.000Z');
  await seedAgentRun(db, admin.id, adminProject, 'completed', '', '2026-01-03T13:00:00.000Z');
  await seedWorkflowRun(db, user.id, userProject, 'failed', 'step 1 (analysis) failed: 502', '2026-01-04T08:00:00.000Z');
  await seedWorkflowRun(db, admin.id, adminProject, 'stopped', 'credit budget exhausted', '2026-01-04T09:00:00.000Z');
  await seedScheduleFire(db, user.id, 'schedule 1 → run 2 (completed)', '2026-01-04T10:00:00.000Z');
  await seedScheduleFire(db, user.id, 'schedule 3 failed: workflow 99 not found', '2026-01-05T07:00:00.000Z');
  return { db, adminId: admin.id, userId: user.id, projectId: userProject };
}

test('adminOverview aggregates the platform exactly as recorded', async () => {
  const { db } = await seededPlatform();
  const overview = await adminOverview(db);
  assert.deepEqual(overview.users, { total: 2, admins: 1 });
  assert.deepEqual(overview.projects, { total: 3 });
  assert.deepEqual(overview.usage, { calls: 3, tokens_in: 300, tokens_out: 150, cost_credits: 3.75, avg_latency_ms: 80 });
  const planningTask = overview.costs.byTask.find((t) => t.task_kind === 'planning');
  assert.deepEqual(planningTask, { task_kind: 'planning', calls: 1, cost_credits: 2.25 });
  assert.ok(overview.costs.byProvider.length === 1 && overview.costs.byProvider[0].calls === 3, 'all calls ride the stub provider');
  assert.deepEqual(overview.runs.agent_runs, { total: 2, failed: 1 });
  assert.deepEqual(overview.runs.workflow_runs, { total: 2, failed: 1 }, 'stopped is a deliberate state, not a failure');
  assert.equal(overview.schedule_failures, 1, 'only the failed fire counts');
  assert.equal(overview.migrations.driver, 'sqlite');
  assert.equal(overview.migrations.upToDate, true);
});

test('adminUsers lists live per-user aggregates and paginates honestly', async () => {
  const { db, adminId, userId } = await seededPlatform();
  const users = await adminUsers(db, parseAdminPage(null, null));
  assert.equal(users.length, 2);
  assert.deepEqual(
    users.map((u) => u.id),
    [adminId, userId],
    'id order is stable'
  );
  const [adminRow, userRow] = users;
  assert.equal(adminRow.role, 'admin');
  assert.equal(userRow.role, 'user');
  assert.equal(userRow.projects, 2);
  assert.equal(userRow.calls, 2);
  assert.equal(userRow.cost_credits, 1.5);
  assert.equal(userRow.last_activity, '2026-01-02T11:00:00.000Z', 'last activity is the MAX of the user\'s usage rows');
  assert.equal(adminRow.calls, 1);

  // A user with no usage shows zeros and null — never invented numbers.
  const quiet = await registerUser(db, 'quiet-user@nova.test', 'password123', 'صامت');
  const all = await adminUsers(db, parseAdminPage('200', '0'));
  const quietRow = all.find((u) => u.id === quiet.id);
  assert.deepEqual(
    { calls: quietRow?.calls, tokens_in: quietRow?.tokens_in, cost_credits: quietRow?.cost_credits, last_activity: quietRow?.last_activity ?? null },
    { calls: 0, tokens_in: 0, cost_credits: 0, last_activity: null }
  );

  const page = await adminUsers(db, parseAdminPage('1', '1'));
  assert.equal(page.length, 1);
  assert.equal(page[0].id, userId);
});

test('adminUserDetail returns the recorded profile and 404s for an unknown id', async () => {
  const { db, userId } = await seededPlatform();
  const detail = await adminUserDetail(db, userId);
  assert.equal(detail.user.email, 'seed-user@nova.test');
  assert.equal(detail.user.calls, 2);
  assert.equal(detail.byTask.length, 2, 'both task kinds are aggregated');
  assert.ok(detail.byTask.some((t) => t.task_kind === 'simple_qa' && t.cost_credits === 1.5));
  assert.equal(detail.recent_agent_runs.length, 1);
  assert.equal((detail.recent_agent_runs[0] as { status: string }).status, 'failed');
  assert.equal(detail.recent_workflow_runs.length, 1);
  await assert.rejects(() => adminUserDetail(db, 999999), (err: unknown) => err instanceof HttpError && err.status === 404);
});

test('adminErrors surfaces exactly the recorded failures, newest first — not a general error log', async () => {
  const { db } = await seededPlatform();
  const errors = await adminErrors(db, parseAdminPage(null, null));
  assert.equal(errors.length, 3, 'two failed runs plus one failed schedule fire');
  assert.deepEqual(errors.map((e) => e.kind), ['schedule_fire', 'workflow_run', 'agent_run'], 'newest first');
  assert.equal(errors[0].created_at, '2026-01-05T07:00:00.000Z');
  assert.match(errors[1].reason, /step 1 \(analysis\) failed/);
  assert.equal(errors[1].name, 'مسار التقرير');
  assert.match(errors[2].reason, /step 2 \(chat\) failed/);
  assert.equal(errors[2].name, 'عامل الفحص');
  assert.ok(errors.every((e) => e.kind !== 'agent_run' || e.reason.includes('failed')), 'deliberate states never appear');
  // The completed agent run, the stopped workflow run and the successful
  // schedule fire are NOT errors and are not listed.
  assert.ok(!errors.some((e) => e.kind === 'agent_run' && e.reason === ''));
  assert.ok(!errors.some((e) => e.kind === 'workflow_run' && e.reason.includes('credit budget exhausted')));
  assert.ok(!errors.some((e) => e.reason.includes('run 2 (completed)')));

  const sliced = await adminErrors(db, parseAdminPage('2', '0'));
  assert.equal(sliced.length, 2, 'the limit slices the merged feed');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-admin-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('admin routes over HTTP: 401 anonymous, 403 plain users, honest 200s for the admin', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Anonymous: 401 everywhere.
  for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/errors', '/api/admin/users/1']) {
    const res = await fetch(base + path, { headers: {} });
    assert.equal(res.status, 401, path + ' requires a session');
  }

  // The FIRST registration on this empty database bootstraps as admin.
  const stamp = Date.now();
  const regAdmin = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `http-admin-${stamp}@nova.test`, password: 'password-123', name: 'مدير النشر' }),
  });
  const adminAuth = (await regAdmin.json()) as { token: string; user: { role: string } };
  assert.equal(adminAuth.user.role, 'admin', 'the first registered user bootstraps as admin');
  const adminHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

  const regPlain = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `http-plain-${stamp}@nova.test`, password: 'password-123', name: 'مستخدم عادي' }),
  });
  const plainAuth = (await regPlain.json()) as { token: string; user: { role: string } };
  assert.equal(plainAuth.user.role, 'user');
  const plainHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${plainAuth.token}` };

  // A plain user is refused on every admin route.
  for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/errors', '/api/admin/users/1']) {
    const res = await fetch(base + path, { headers: plainHeaders });
    assert.equal(res.status, 403, path + ' refuses non-admins');
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /Admin access required/);
  }

  // The admin sees the platform: both users, no recorded failures yet.
  const overviewRes = await fetch(`${base}/api/admin/overview`, { headers: adminHeaders });
  assert.equal(overviewRes.status, 200);
  const overview = (await overviewRes.json()) as { users: { total: number; admins: number }; migrations: { upToDate: boolean } };
  assert.deepEqual(overview.users, { total: 2, admins: 1 });
  assert.equal(overview.migrations.upToDate, true);

  const usersRes = await fetch(`${base}/api/admin/users`, { headers: adminHeaders });
  const users = (await usersRes.json()) as { users: Array<{ email: string; role: string; calls: number }> };
  assert.equal(users.users.length, 2);
  assert.ok(users.users.some((u) => u.role === 'admin' && u.email === `http-admin-${stamp}@nova.test`));
  assert.ok(users.users.every((u) => u.calls === 0), 'fresh registrations show zero usage — never invented');

  const errorsRes = await fetch(`${base}/api/admin/errors`, { headers: adminHeaders });
  const errors = (await errorsRes.json()) as { errors: unknown[] };
  assert.deepEqual(errors, { errors: [] }, 'an empty platform has no recorded failures');

  // A pagination cap is honored over HTTP too.
  const capped = await fetch(`${base}/api/admin/users?limit=500`, { headers: adminHeaders });
  assert.equal(capped.status, 200);

  const detailRes = await fetch(`${base}/api/admin/users/999999`, { headers: adminHeaders });
  assert.equal(detailRes.status, 404, 'an unknown user is 404, honestly');
});
