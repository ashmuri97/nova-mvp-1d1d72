import { HttpError } from './router.js';
import type { DataStore } from './store/types.js';

/**
 * Scale & Governance, Phase 7 tranche 5: billing — credits & plans, honest.
 *
 * What was already real stays untouched: every model call costs credits
 * (usage_events), the balance is enforced hard (402 in the orchestrator) and
 * soft budgets warn before and after (src/budget.ts). What was missing — and
 * what this tranche adds — is everything on the OTHER side of the balance:
 *
 * - A CREDIT LEDGER (`credit_events`): every grant now leaves a row — admin
 *   adjustments, plan grants and plan renewals. The registration default
 *   (1000 credits from migration 1's column default) predates the ledger and
 *   is NOT retroactively recorded — stated, not invented.
 * - ADMIN CREDIT ADJUSTMENT (`adjustCredits`): the audited path that replaces
 *   ADR-021's documented "no credit adjustment" gap. A balance can never go
 *   negative through it (409), and every change carries a reason.
 * - PLANS & SUBSCRIPTIONS (`plans`, `plan_subscriptions`): a seeded plan
 *   registry (free / pro) with a monthly credit allowance, assigned by an
 *   admin and renewed by an in-process sweep. There is NO payment processing
 *   anywhere: `price_display` is informational text, no gateway, no
 *   webhooks, no invoices — the docs say so instead of implying commerce.
 *
 * The renewal interval is a fixed 30 days (not calendar months), and a sweep
 * that finds a long-overdue renewal grants ONE interval and jumps forward —
 * no catch-up for downtime, exactly like the workflow scheduler.
 */

/** One renewal interval: a fixed 30 days, not calendar months (stated, not hidden). */
export const PLAN_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

/** The billing sweep's own in-process timer, one minute like the scheduler's. */
export const BILLING_TICK_MS = 60_000;

export interface PlanRecord {
  id: number;
  name: string;
  monthlyCredits: number;
  priceDisplay: string;
  isActive: boolean;
}

export interface SubscriptionRecord {
  planId: number;
  planName: string;
  monthlyCredits: number;
  priceDisplay: string;
  renewedAt: string;
}

export interface CreditEventRecord {
  id: number;
  delta: number;
  kind: string;
  reason: string;
  actorId: number | null;
  createdAt: string;
}

export interface CreditSummary {
  credits: number;
  /** Lifetime spend from usage_events (the existing hard-currency record). */
  spent: number;
  /** Lifetime granted credits from the ledger (adjustments, plans). */
  granted: number;
  subscription: SubscriptionRecord | null;
  /** The newest 50 ledger rows, newest first. */
  events: CreditEventRecord[];
}

export interface AdjustmentResult {
  id: number;
  email: string;
  credits: number;
  delta: number;
  reason: string;
}

async function audit(db: DataStore, userId: number, action: string, detail: string): Promise<void> {
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [userId, action, detail]);
}

// ---------- plans ----------

/** Every active plan, cheapest first. */
export async function listPlans(db: DataStore): Promise<PlanRecord[]> {
  const rows = await db.all<{ id: number; name: string; monthly_credits: number; price_display: string; is_active: number }>(
    'SELECT id, name, monthly_credits, price_display, is_active FROM plans WHERE is_active = 1 ORDER BY monthly_credits ASC, id ASC'
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    monthlyCredits: r.monthly_credits,
    priceDisplay: r.price_display,
    isActive: r.is_active === 1,
  }));
}

/** The user's subscription with its plan, or null when they have none. */
export async function getSubscription(db: DataStore, userId: number): Promise<SubscriptionRecord | null> {
  const row = await db.get<{
    plan_id: number; plan_name: string; monthly_credits: number; price_display: string; renewed_at: string;
  }>(
    `SELECT s.plan_id, p.name AS plan_name, p.monthly_credits, p.price_display, s.renewed_at
     FROM plan_subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.user_id = ?`,
    [userId]
  );
  if (!row) return null;
  return {
    planId: row.plan_id,
    planName: row.plan_name,
    monthlyCredits: row.monthly_credits,
    priceDisplay: row.price_display,
    renewedAt: row.renewed_at,
  };
}

/**
 * Assign (or change) a user's plan. The first month's credits are granted
 * IMMEDIATELY and the next renewal is one interval away — so reassigning a
 * plan regrants (an operator action, audited, exactly like a credit
 * adjustment would). Everything inside one transaction: the subscription,
 * the grant, the ledger row and the audit row land together or not at all.
 */
export async function assignPlan(
  db: DataStore,
  actorId: number,
  targetUserId: number,
  planId: number
): Promise<{ userId: number; plan: SubscriptionRecord }> {
  if (!Number.isInteger(planId)) {
    throw new HttpError(400, 'planId must be an integer');
  }
  const user = await db.get<{ id: number; email: string }>('SELECT id, email FROM users WHERE id = ?', [targetUserId]);
  if (!user) throw new HttpError(404, 'User not found');
  const plan = await db.get<{ id: number; name: string; monthly_credits: number; price_display: string; is_active: number }>(
    'SELECT id, name, monthly_credits, price_display, is_active FROM plans WHERE id = ?',
    [planId]
  );
  if (!plan || plan.is_active !== 1) throw new HttpError(404, 'Plan not found');
  const now = new Date();
  const renewedAt = new Date(now.getTime() + PLAN_INTERVAL_MS).toISOString();
  await db.transaction(async () => {
    const existing = await db.get('SELECT user_id FROM plan_subscriptions WHERE user_id = ?', [targetUserId]);
    if (existing) {
      await db.run('UPDATE plan_subscriptions SET plan_id = ?, renewed_at = ? WHERE user_id = ?', [plan.id, renewedAt, targetUserId]);
    } else {
      await db.run('INSERT INTO plan_subscriptions (user_id, plan_id, renewed_at) VALUES (?, ?, ?)', [targetUserId, plan.id, renewedAt]);
    }
    await db.run('UPDATE users SET credits = credits + ? WHERE id = ?', [plan.monthly_credits, targetUserId]);
    await db.run('INSERT INTO credit_events (user_id, delta, kind, reason, actor_id) VALUES (?, ?, ?, ?, ?)', [
      targetUserId, plan.monthly_credits, 'plan_grant', `plan '${plan.name}' assigned by admin ${actorId}`, actorId,
    ]);
    await audit(db, targetUserId, 'user.plan_assigned',
      `actor ${actorId} assigned plan ${plan.id} (${plan.name}, +${plan.monthly_credits} credits) to user ${targetUserId} (${user.email})`);
  });
  return {
    userId: targetUserId,
    plan: {
      planId: plan.id,
      planName: plan.name,
      monthlyCredits: plan.monthly_credits,
      priceDisplay: plan.price_display,
      renewedAt,
    },
  };
}

/** Cancel a user's subscription. Cancelling with no subscription is a 400 (a change must be a change). */
export async function cancelPlan(db: DataStore, actorId: number, targetUserId: number): Promise<{ userId: number }> {
  const user = await db.get<{ id: number; email: string }>('SELECT id, email FROM users WHERE id = ?', [targetUserId]);
  if (!user) throw new HttpError(404, 'User not found');
  const existing = await db.get<{ plan_id: number }>('SELECT plan_id FROM plan_subscriptions WHERE user_id = ?', [targetUserId]);
  if (!existing) throw new HttpError(400, 'User has no plan subscription');
  await db.transaction(async () => {
    await db.run('DELETE FROM plan_subscriptions WHERE user_id = ?', [targetUserId]);
    await audit(db, targetUserId, 'user.plan_cancelled', `actor ${actorId} cancelled the plan of user ${targetUserId} (${user.email})`);
  });
  return { userId: targetUserId };
}

// ---------- credit adjustment ----------

/**
 * The audited admin path for changing a balance. delta must be a finite
 * non-zero number and reason a non-empty string; the resulting balance can
 * never be negative (409 — the balance is a hard currency, not a debt).
 */
export async function adjustCredits(
  db: DataStore,
  actorId: number,
  targetUserId: number,
  delta: number,
  reason: string
): Promise<AdjustmentResult> {
  const d = Number(delta);
  if (!Number.isFinite(d) || d === 0) {
    throw new HttpError(400, 'delta must be a non-zero finite number');
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    throw new HttpError(400, 'reason is required');
  }
  const trimmed = reason.trim();
  const user = await db.get<{ id: number; email: string; credits: number }>(
    'SELECT id, email, credits FROM users WHERE id = ?',
    [targetUserId]
  );
  if (!user) throw new HttpError(404, 'User not found');
  const next = user.credits + d;
  if (next < 0) {
    throw new HttpError(409, `Adjustment would leave a negative balance (${user.credits.toFixed(2)} ${d >= 0 ? '+' : ''}${d.toFixed(2)})`);
  }
  await db.transaction(async () => {
    await db.run('UPDATE users SET credits = credits + ? WHERE id = ?', [d, targetUserId]);
    await db.run('INSERT INTO credit_events (user_id, delta, kind, reason, actor_id) VALUES (?, ?, ?, ?, ?)', [
      targetUserId, d, 'admin_adjustment', trimmed, actorId,
    ]);
    await audit(db, targetUserId, 'user.credits_adjusted',
      `actor ${actorId} adjusted user ${targetUserId} (${user.email}) credits from ${user.credits.toFixed(2)} to ${next.toFixed(2)} (${trimmed})`);
  });
  return { id: user.id, email: user.email, credits: next, delta: d, reason: trimmed };
}

// ---------- the user's own view ----------

/** Balance, lifetime spend, lifetime grants, the live subscription and the newest ledger rows. */
export async function creditSummary(db: DataStore, userId: number): Promise<CreditSummary> {
  const user = await db.get<{ credits: number }>('SELECT credits FROM users WHERE id = ?', [userId]);
  if (!user) throw new HttpError(404, 'User not found');
  const spentRow = await db.get<{ spent: number }>(
    'SELECT COALESCE(SUM(cost_credits), 0) AS spent FROM usage_events WHERE user_id = ?',
    [userId]
  );
  const grantedRow = await db.get<{ granted: number }>(
    'SELECT COALESCE(SUM(delta), 0) AS granted FROM credit_events WHERE user_id = ? AND delta > 0',
    [userId]
  );
  const events = await db.all<{ id: number; delta: number; kind: string; reason: string; actor_id: number | null; created_at: string }>(
    'SELECT id, delta, kind, reason, actor_id, created_at FROM credit_events WHERE user_id = ? ORDER BY id DESC LIMIT 50',
    [userId]
  );
  return {
    credits: user.credits,
    spent: spentRow ? spentRow.spent : 0,
    granted: grantedRow ? grantedRow.granted : 0,
    subscription: await getSubscription(db, userId),
    events: events.map((e) => ({
      id: e.id,
      delta: e.delta,
      kind: e.kind,
      reason: e.reason,
      actorId: e.actor_id,
      createdAt: e.created_at,
    })),
  };
}

// ---------- the renewal sweep ----------

export interface BillingSweepResult {
  /** Subscriptions whose renewal was due. */
  due: number;
  /** Renewals that granted credits. */
  granted: number;
}

/**
 * Renews every due subscription: grants the plan's monthly credits, records a
 * ledger row and an audit row, and advances the renewal date by one
 * interval. A renewal that is LONG overdue (server downtime, a stopped
 * process) grants ONE interval and jumps to now + interval — no catch-up,
 * exactly like the workflow scheduler. Each renewal is its own transaction,
 * and a failed one is audited and skipped, never thrown: a broken renewal
 * must not stop the sweep for everyone else.
 */
export async function billingTick(db: DataStore, now: Date = new Date()): Promise<BillingSweepResult> {
  const nowIso = now.toISOString();
  const due = await db.all<{ user_id: number; plan_name: string; monthly_credits: number }>(
    `SELECT s.user_id, p.name AS plan_name, p.monthly_credits
     FROM plan_subscriptions s JOIN plans p ON p.id = s.plan_id
     WHERE p.is_active = 1 AND s.renewed_at <= ? ORDER BY s.renewed_at ASC`,
    [nowIso]
  );
  const result: BillingSweepResult = { due: due.length, granted: 0 };
  const nextRenewal = new Date(now.getTime() + PLAN_INTERVAL_MS).toISOString();
  for (const sub of due) {
    try {
      await db.transaction(async () => {
        await db.run('UPDATE users SET credits = credits + ? WHERE id = ?', [sub.monthly_credits, sub.user_id]);
        await db.run('INSERT INTO credit_events (user_id, delta, kind, reason) VALUES (?, ?, ?, ?)', [
          sub.user_id, sub.monthly_credits, 'plan_renewal', `plan '${sub.plan_name}' monthly renewal`,
        ]);
        await audit(db, sub.user_id, 'billing.renewal',
          `plan '${sub.plan_name}' renewed for user ${sub.user_id}: +${sub.monthly_credits} credits`);
      });
      result.granted++;
    } catch (err) {
      // A broken renewal is recorded honestly and skipped — it retries at
      // the NEXT interval, not on every tick.
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        sub.user_id, 'billing.renewal',
        `renewal of plan '${sub.plan_name}' failed: ${err instanceof Error ? err.message.slice(0, 160) : 'unknown error'}`,
      ]).catch(() => { /* the ledger write itself failed; nothing more to do */ });
    } finally {
      await db.run('UPDATE plan_subscriptions SET renewed_at = ? WHERE user_id = ?', [nextRenewal, sub.user_id]);
    }
  }
  return result;
}

/**
 * The in-process timer: every tick runs the renewal sweep. Like the workflow
 * scheduler's timer it is unref'd (never keeps the process alive) and
 * in-flight-guarded (a slow sweep is never piled on top of). While the
 * process is down nothing renews, and missed renewals grant one interval at
 * the next tick — never backfilled.
 */
export function startBillingTimer(db: DataStore, tickMs: number = BILLING_TICK_MS): NodeJS.Timeout {
  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    billingTick(db).catch(() => { /* audited inside the sweep; the timer must survive */ }).finally(() => { sweeping = false; });
  }, tickMs);
  timer.unref?.();
  return timer;
}
