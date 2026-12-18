import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import type { DataStore } from '../src/store/types.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { HttpError } from '../src/router.js';
import {
  listPlans, getSubscription, assignPlan, cancelPlan, adjustCredits, creditSummary,
  billingTick, PLAN_INTERVAL_MS,
} from '../src/billing.js';

/**
 * Scale & Governance, tranche 5: billing — credits & plans (Phase 7).
 *
 * Coverage: migration 14 (the seeded plan registry, per-user subscriptions
 * and the credit ledger), the audited admin credit adjustment (the path
 * that replaces ADR-021's documented "no credit adjustment" gap — validation,
 * the never-negative invariant, ledger + audit rows), the user's own credit
 * summary (balance, lifetime spend, grants, subscription, newest ledger
 * rows), plan assignment (first month granted immediately, audited;
 * cancellation without refund), the renewal sweep (due renewals grant once,
 * a long-overdue renewal grants ONE interval — no catch-up for downtime),
 * and one HTTP deployment test for the whole thing over the wire.
 *
 * Honest scope (stated, not hidden): there is NO payment processing
 * anywhere — price_display is informational text; spend stays recorded in
 * usage_events (the ledger records grants only); and the 1000-credit
 * registration default predates the ledger and is not retroactively listed.
 */

const isHttpError = (status: number, match?: RegExp) => (err: unknown): boolean =>
  err instanceof HttpError && err.status === status && (!match || match.test(err.message));

/** A fresh store with two users: the first bootstraps as admin. */
async function seedTwo() {
  const db = openDatabase(':memory:');
  const admin = await registerUser(db, 'owner@test.com', 'password-123', 'المدير');
  const member = await registerUser(db, 'member@test.com', 'password-123', 'العضو');
  return { db, admin, member };
}

async function auditDetails(db: DataStore, action: string): Promise<string[]> {
  const rows = await db.all<{ detail: string }>('SELECT detail FROM audit_log WHERE action = ? ORDER BY id', [action]);
  return rows.map((r) => r.detail);
}

async function creditEvents(db: DataStore, userId: number): Promise<Array<{ delta: number; kind: string; reason: string; actor_id: number | null }>> {
  return db.all('SELECT delta, kind, reason, actor_id FROM credit_events WHERE user_id = ? ORDER BY id', [userId]);
}

// ---------- migration 14 ----------

test('migration 14 creates the billing tables and seeds the two plans', async () => {
  const db = openDatabase(':memory:');
  const status = await migrationStatus(db);
  // Unpinned from a literal version: the ledger's latest is always the
  // registry's last, so later tranches do not break this suite.
  assert.equal(status.latest, MIGRATIONS[MIGRATIONS.length - 1].version);
  const applied = status.applied.map((m) => m.version);
  assert.ok(applied.includes(14));
  assert.equal(MIGRATIONS.find((m) => m.version === 14)?.name, 'billing-plans');

  for (const table of ['plans', 'plan_subscriptions', 'credit_events']) {
    const t = await db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    assert.ok(t, `${table} exists`);
  }

  const plans = await db.all<{ name: string; monthly_credits: number }>('SELECT name, monthly_credits FROM plans ORDER BY monthly_credits');
  assert.deepEqual(plans.map((p) => p.name), ['free', 'pro']);
  assert.equal(plans[0].monthly_credits, 1000);
  assert.equal(plans[1].monthly_credits, 10000);

  // The plan name is UNIQUE (the seed's idempotency rides on it).
  await assert.rejects(
    db.run("INSERT INTO plans (name, monthly_credits) VALUES ('free', 999)"),
    /UNIQUE/i,
    'a duplicate plan name is refused'
  );

  // One subscription per user: the table is keyed on the user.
  const user = await registerUser(db, 'sub@test.com', 'password-123', 'مشترك');
  await db.run("INSERT INTO plan_subscriptions (user_id, plan_id, renewed_at) VALUES (?, (SELECT id FROM plans WHERE name = 'free'), ?)", [user.id, new Date().toISOString()]);
  await assert.rejects(
    db.run("INSERT INTO plan_subscriptions (user_id, plan_id, renewed_at) VALUES (?, (SELECT id FROM plans WHERE name = 'free'), ?)", [user.id, new Date().toISOString()]),
    /UNIQUE/i,
    'a user cannot subscribe twice'
  );
});

// ---------- admin credit adjustment ----------

test('adjustCredits refuses zero/NaN deltas, empty reasons and unknown users', async () => {
  const { db, admin, member } = await seedTwo();
  await assert.rejects(adjustCredits(db, admin.id, member.id, 0, 'صفر'), isHttpError(400, /non-zero/));
  await assert.rejects(adjustCredits(db, admin.id, member.id, Number.NaN, 'ليس رقماً'), isHttpError(400, /non-zero/));
  await assert.rejects(adjustCredits(db, admin.id, member.id, Number.POSITIVE_INFINITY, 'لا نهائي'), isHttpError(400, /non-zero/));
  await assert.rejects(adjustCredits(db, admin.id, member.id, 10, '   '), isHttpError(400, /reason is required/));
  await assert.rejects(adjustCredits(db, admin.id, member.id, 10, ''), isHttpError(400, /reason is required/));
  await assert.rejects(adjustCredits(db, admin.id, 999, 10, 'غير موجود'), isHttpError(404, /User not found/));
});

test('adjustCredits moves the balance both ways and never below zero', async () => {
  const { db, admin, member } = await seedTwo();
  const before = member.credits; // the seeded 1000

  const grant = await adjustCredits(db, admin.id, member.id, 250.5, 'منحة تشغيلية');
  assert.equal(grant.credits, before + 250.5);
  assert.equal(grant.delta, 250.5);
  assert.equal(grant.reason, 'منحة تشغيلية');

  const partial = await adjustCredits(db, admin.id, member.id, -100, 'خصم جزئي');
  assert.equal(partial.credits, before + 150.5);

  // The balance is a hard currency, not a debt.
  await assert.rejects(
    adjustCredits(db, admin.id, member.id, -100000, 'خصم مستحيل'),
    isHttpError(409, /negative balance/)
  );

  // Every accepted change left a ledger row and an audit row.
  const events = await creditEvents(db, member.id);
  assert.equal(events.length, 2);
  assert.equal(events[0].delta, 250.5);
  assert.equal(events[0].kind, 'admin_adjustment');
  assert.equal(events[0].actor_id, admin.id);
  assert.equal(events[1].delta, -100);
  const audits = await auditDetails(db, 'user.credits_adjusted');
  assert.equal(audits.length, 2);
  assert.match(audits[0], /منحة تشغيلية/);
  assert.match(audits[0], new RegExp(`${before.toFixed(2)}`));
});

// ---------- the user's own summary ----------

test('creditSummary reports balance, lifetime spend, grants and the newest ledger rows', async () => {
  const { db, admin, member } = await seedTwo();
  await adjustCredits(db, admin.id, member.id, 300, 'منحة');
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [member.id, 'local', 'nova-local', 'chat', 10, 10, 2.5, 5]
  );

  const summary = await creditSummary(db, member.id);
  // The raw usage row records spend without moving the balance — deducting
  // credits is the orchestrator's job (402 enforcement), not the ledger's.
  assert.equal(summary.credits, 1000 + 300);
  assert.equal(summary.spent, 2.5, 'lifetime spend comes from usage_events');
  assert.equal(summary.granted, 300);
  assert.equal(summary.events.length, 1);
  assert.equal(summary.events[0].kind, 'admin_adjustment');
  assert.equal(summary.subscription, null);
  await assert.rejects(creditSummary(db, 999), isHttpError(404, /User not found/));

  // A fresh user sees zeros and an empty ledger — never invented numbers.
  const fresh = await creditSummary(db, admin.id);
  assert.equal(fresh.credits, 1000);
  assert.equal(fresh.spent, 0);
  assert.equal(fresh.granted, 0);
  assert.equal(fresh.events.length, 0);
  // The registration default predates the ledger and is honestly absent.
  const registrationGrant = await db.get('SELECT id FROM credit_events WHERE kind = ?', ['registration']);
  assert.equal(registrationGrant, undefined);
});

// ---------- plans & subscriptions ----------

test('listPlans returns the seeded registry, cheapest first', async () => {
  const { db } = await seedTwo();
  const plans = await listPlans(db);
  assert.equal(plans.length, 2);
  assert.equal(plans[0].name, 'free');
  assert.equal(plans[0].monthlyCredits, 1000);
  assert.equal(plans[0].priceDisplay, '0');
  assert.equal(plans[1].name, 'pro');
  assert.equal(plans[1].priceDisplay, '10 USD / month');
  assert.ok(plans.every((p) => p.isActive));
});

test('assignPlan validates its inputs and grants the first month immediately', async () => {
  const { db, admin, member } = await seedTwo();
  const plans = await listPlans(db);
  const pro = plans.find((p) => p.name === 'pro')!;

  await assert.rejects(assignPlan(db, admin.id, 999, pro.id), isHttpError(404, /User not found/));
  await assert.rejects(assignPlan(db, admin.id, member.id, 999), isHttpError(404, /Plan not found/));
  await assert.rejects(assignPlan(db, admin.id, member.id, 12.5), isHttpError(400, /planId must be an integer/));

  const before = member.credits;
  const assigned = await assignPlan(db, admin.id, member.id, pro.id);
  assert.equal(assigned.plan.planName, 'pro');
  assert.equal(assigned.plan.monthlyCredits, 10000);

  // The first month is granted on assignment, and the next renewal is one
  // fixed 30-day interval away.
  const summary = await creditSummary(db, member.id);
  assert.equal(summary.credits, before + 10000);
  assert.equal(summary.subscription?.planName, 'pro');
  const renewed = new Date(summary.subscription!.renewedAt).getTime();
  const expected = Date.now() + PLAN_INTERVAL_MS;
  assert.ok(Math.abs(renewed - expected) < 5_000, 'the renewal date is one interval from now');

  const events = await creditEvents(db, member.id);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'plan_grant');
  assert.equal(events[0].delta, 10000);
  assert.equal(events[0].actor_id, admin.id);
  const audits = await auditDetails(db, 'user.plan_assigned');
  assert.equal(audits.length, 1);
  assert.match(audits[0], /pro/);
});

test('reassigning changes the plan and regrants; cancelling removes the subscription', async () => {
  const { db, admin, member } = await seedTwo();
  const plans = await listPlans(db);
  const free = plans.find((p) => p.name === 'free')!;
  const pro = plans.find((p) => p.name === 'pro')!;

  await assignPlan(db, admin.id, member.id, free.id);
  const creditsAfterFree = (await creditSummary(db, member.id)).credits;
  const reassigned = await assignPlan(db, admin.id, member.id, pro.id);
  assert.equal(reassigned.plan.planName, 'pro');
  const summary = await creditSummary(db, member.id);
  assert.equal(summary.credits, creditsAfterFree + 10000, 'reassignment regrants — an operator action, audited');
  assert.equal(summary.subscription?.planName, 'pro');

  await cancelPlan(db, admin.id, member.id);
  assert.equal(await getSubscription(db, member.id), null);
  assert.equal((await creditEvents(db, member.id)).length, 2, 'cancelling refunds nothing');
  assert.ok((await auditDetails(db, 'user.plan_cancelled')).length === 1);

  await assert.rejects(cancelPlan(db, admin.id, member.id), isHttpError(400, /no plan subscription/));
  await assert.rejects(cancelPlan(db, admin.id, 999), isHttpError(404, /User not found/));
});

// ---------- the renewal sweep ----------

test('billingTick renews due subscriptions once and never catches up', async () => {
  const { db, admin, member } = await seedTwo();
  const plans = await listPlans(db);
  const pro = plans.find((p) => p.name === 'pro')!;
  await assignPlan(db, admin.id, member.id, pro.id);

  const now = new Date();
  const creditsBefore = (await creditSummary(db, member.id)).credits;

  // Not due: the renewal date is one interval away, so a tick now grants nothing.
  const idle = await billingTick(db, now);
  assert.equal(idle.due, 0);
  assert.equal(idle.granted, 0);
  assert.equal((await creditSummary(db, member.id)).credits, creditsBefore);

  // Force the subscription due (as downtime would), then sweep.
  await db.run('UPDATE plan_subscriptions SET renewed_at = ?', [new Date(now.getTime() - 1000).toISOString()]);
  const due = await billingTick(db, now);
  assert.equal(due.due, 1);
  assert.equal(due.granted, 1);
  const after = await creditSummary(db, member.id);
  assert.equal(after.credits, creditsBefore + 10000);
  assert.equal(after.subscription!.planName, 'pro');
  const renewed = new Date(after.subscription!.renewedAt).getTime();
  assert.ok(Math.abs(renewed - (now.getTime() + PLAN_INTERVAL_MS)) < 5_000, 'the renewal jumps one interval forward');

  const events = await creditEvents(db, member.id);
  assert.equal(events.filter((e) => e.kind === 'plan_renewal').length, 1);
  assert.ok((await auditDetails(db, 'billing.renewal')).length === 1);

  // A second immediate tick grants nothing — the date advanced.
  const again = await billingTick(db, now);
  assert.equal(again.due, 0);
  assert.equal(again.granted, 0);

  // A LONG overdue renewal (90 days of downtime) grants ONE interval, never three.
  const ninetyDays = 90 * 24 * 60 * 60 * 1000;
  await db.run('UPDATE plan_subscriptions SET renewed_at = ?', [new Date(now.getTime() - ninetyDays).toISOString()]);
  const late = await billingTick(db, now);
  assert.equal(late.due, 1);
  assert.equal(late.granted, 1);
  const afterLate = await creditSummary(db, member.id);
  assert.equal(afterLate.credits, creditsBefore + 20000, 'one grant for the whole gap — no catch-up');
  const lateRenewed = new Date(afterLate.subscription!.renewedAt).getTime();
  assert.ok(Math.abs(lateRenewed - (now.getTime() + PLAN_INTERVAL_MS)) < 5_000);
});

test('billingTick skips inactive plans entirely — no grant, no advance', async () => {
  const { db, admin, member } = await seedTwo();
  const plans = await listPlans(db);
  const free = plans.find((p) => p.name === 'free')!;
  await assignPlan(db, admin.id, member.id, free.id);
  await db.run('UPDATE plans SET is_active = 0 WHERE id = ?', [free.id]);
  const overdue = new Date(Date.now() - 1000).toISOString();
  await db.run('UPDATE plan_subscriptions SET renewed_at = ?', [overdue]);

  const result = await billingTick(db);
  assert.equal(result.due, 0, 'an inactive plan is not even due — the join filters it');
  assert.equal(result.granted, 0);
  const sub = await db.get<{ renewed_at: string }>('SELECT renewed_at FROM plan_subscriptions WHERE user_id = ?', [member.id]);
  assert.equal(sub?.renewed_at, overdue, 'the tick does not touch what it skips');
  const credits = (await creditSummary(db, member.id)).credits;
  assert.equal(credits, 1000 + 1000, 'only the assignment grant happened');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-billing-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('billing over HTTP: audited adjustment, the plan registry, assignment and cancellation on the wire', async () => {
  // This test walks several auth-surface routes; its limiting behaviour is
  // covered by ratelimit.test.ts, so the budget is disabled here.
  process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN = '0';
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'Content-Type': 'application/json' };
  const authJson = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const stamp = Date.now();
  const reg = (email: string, name: string) =>
    fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password-123', name }) });

  const admin = (await (await reg(`billing-1-${stamp}@nova.test`, 'المدير')).json()) as { token: string; user: { id: number } };
  const user = (await (await reg(`billing-2-${stamp}@nova.test`, 'المستخدم')).json()) as { token: string; user: { id: number } };
  const plansRes = await fetch(`${base}/api/plans`, { headers: authJson(user.token) });
  assert.equal(plansRes.status, 200);
  const plansBody = (await plansRes.json()) as { plans: Array<{ id: number; name: string; monthlyCredits: number }> };
  assert.deepEqual(plansBody.plans.map((p) => p.name), ['free', 'pro']);
  const pro = plansBody.plans.find((p) => p.name === 'pro')!;

  // A non-admin cannot adjust credits or assign plans.
  const forbiddenCredits = await fetch(`${base}/api/admin/users/${user.user.id}/credits`, {
    method: 'POST', headers: authJson(user.token), body: JSON.stringify({ delta: 1000, reason: 'محاولة' }),
  });
  assert.equal(forbiddenCredits.status, 403);
  const forbiddenPlan = await fetch(`${base}/api/admin/users/${user.user.id}/plan`, {
    method: 'POST', headers: authJson(user.token), body: JSON.stringify({ planId: pro.id }),
  });
  assert.equal(forbiddenPlan.status, 403);

  // The audited adjustment over the wire.
  const adjust = await fetch(`${base}/api/admin/users/${user.user.id}/credits`, {
    method: 'POST', headers: authJson(admin.token), body: JSON.stringify({ delta: 250.5, reason: 'منحة عبر السلك' }),
  });
  assert.equal(adjust.status, 200);
  const adjusted = (await adjust.json()) as { credits: number };
  assert.equal(adjusted.credits, 1250.5);

  // The user sees their own ledger.
  const mine = await fetch(`${base}/api/me/credits`, { headers: authJson(user.token) });
  assert.equal(mine.status, 200);
  const summary = (await mine.json()) as { credits: number; granted: number; events: Array<{ kind: string }>; subscription: { planName: string } | null };
  assert.equal(summary.credits, 1250.5);
  assert.equal(summary.granted, 250.5);
  assert.equal(summary.events[0].kind, 'admin_adjustment');

  // Validation rides the wire honestly.
  const noReason = await fetch(`${base}/api/admin/users/${user.user.id}/credits`, {
    method: 'POST', headers: authJson(admin.token), body: JSON.stringify({ delta: 10, reason: '' }),
  });
  assert.equal(noReason.status, 400);
  const belowZero = await fetch(`${base}/api/admin/users/${user.user.id}/credits`, {
    method: 'POST', headers: authJson(admin.token), body: JSON.stringify({ delta: -99999, reason: 'استحالة' }),
  });
  assert.equal(belowZero.status, 409);

  // Plan assignment grants the first month immediately.
  const assign = await fetch(`${base}/api/admin/users/${user.user.id}/plan`, {
    method: 'POST', headers: authJson(admin.token), body: JSON.stringify({ planId: pro.id }),
  });
  assert.equal(assign.status, 200);
  const assigned = (await assign.json()) as { plan: { planName: string; monthlyCredits: number } };
  assert.equal(assigned.plan.planName, 'pro');
  const afterAssign = await (await fetch(`${base}/api/me/credits`, { headers: authJson(user.token) })).json() as { credits: number; subscription: { planName: string } | null };
  assert.equal(afterAssign.credits, 1250.5 + pro.monthlyCredits);
  assert.equal(afterAssign.subscription?.planName, 'pro');

  // An unknown plan answers 404 honestly; cancellation removes the subscription.
  const unknownPlan = await fetch(`${base}/api/admin/users/${user.user.id}/plan`, {
    method: 'POST', headers: authJson(admin.token), body: JSON.stringify({ planId: 999 }),
  });
  assert.equal(unknownPlan.status, 404);
  const cancel = await fetch(`${base}/api/admin/users/${user.user.id}/plan`, {
    method: 'DELETE', headers: authJson(admin.token),
  });
  assert.equal(cancel.status, 200);
  const afterCancel = await (await fetch(`${base}/api/me/credits`, { headers: authJson(user.token) })).json() as { credits: number; subscription: { planName: string } | null };
  assert.equal(afterCancel.subscription, null, 'cancelling refunds nothing and removes the subscription');
  assert.equal(afterCancel.credits, 1250.5 + pro.monthlyCredits);

  delete process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN;
  // Close here, not only in the after() hook: the runner can fire root hooks
  // before this test binds its socket, and a listening server keeps the
  // process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
