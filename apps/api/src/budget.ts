import { DataStore } from './store/types.js';
import { ModelInfo } from './gateway/types.js';
import { estimateTokens } from './gateway/util.js';
import { HttpError } from './router.js';
import { Language } from './language.js';

/**
 * Cost budgets (Phase 3, tranche 2).
 *
 * A budget is a soft spending limit in credits, tracked per user and
 * optionally per project. Budgets never block an operation by themselves —
 * the hard limit remains the user's credit balance (402). Their job is to
 * warn before and after expensive operations so users notice runaway costs
 * early.
 */

/** Fraction of a budget at which the near-limit warning fires. */
export const BUDGET_WARN_RATIO = 0.8;

export interface BudgetScopeStatus {
  scope: 'user' | 'project';
  /** Configured limit in credits, or null when no budget is set. */
  limit: number | null;
  /** Accumulated spend in credits for this scope. */
  spent: number;
  /** limit - spent, or null when no budget is set (may be negative). */
  remaining: number | null;
}

export interface BudgetSummary {
  scopes: BudgetScopeStatus[];
  warnings: string[];
}

function assertBudgetValue(budget: number | null): void {
  if (budget !== null && (!Number.isFinite(budget) || budget < 0)) {
    throw new HttpError(400, 'budgetCredits must be a non-negative number or null');
  }
}

export async function getUserBudget(db: DataStore, userId: number): Promise<number | null> {
  const row = await db
    .get<{ budget_credits: number | null }>('SELECT budget_credits FROM users WHERE id = ?', [userId]);
  if (!row) throw new HttpError(404, 'User not found');
  return row.budget_credits ?? null;
}

export async function setUserBudget(db: DataStore, userId: number, budget: number | null): Promise<void> {
  assertBudgetValue(budget);
  const row = await db.get('SELECT id FROM users WHERE id = ?', [userId]);
  if (!row) throw new HttpError(404, 'User not found');
  await db.run('UPDATE users SET budget_credits = ? WHERE id = ?', [budget, userId]);
}

export async function getProjectBudget(db: DataStore, projectId: number): Promise<number | null> {
  const row = await db
    .get<{ budget_credits: number | null }>('SELECT budget_credits FROM projects WHERE id = ?', [projectId]);
  if (!row) throw new HttpError(404, 'Project not found');
  return row.budget_credits ?? null;
}

export async function setProjectBudget(db: DataStore, projectId: number, budget: number | null): Promise<void> {
  assertBudgetValue(budget);
  const row = await db.get('SELECT id FROM projects WHERE id = ?', [projectId]);
  if (!row) throw new HttpError(404, 'Project not found');
  await db.run('UPDATE projects SET budget_credits = ? WHERE id = ?', [budget, projectId]);
}

/** Total credits spent by a user across all usage events. */
export async function userSpend(db: DataStore, userId: number): Promise<number> {
  const row = await db
    .get<{ spent: number }>('SELECT COALESCE(SUM(cost_credits), 0) AS spent FROM usage_events WHERE user_id = ?', [userId]);
  return row ? row.spent : 0;
}

/** Total credits spent inside one project (assistant messages of its conversations). */
export async function projectSpend(db: DataStore, projectId: number): Promise<number> {
  const row = await db
    .get<{ spent: number }>(
      `SELECT COALESCE(SUM(m.cost_credits), 0) AS spent
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.project_id = ?`,
      [projectId]
    );
  return row ? row.spent : 0;
}

/** Current per-scope budget status: the user always, the project when given. */
export async function budgetStatus(db: DataStore, userId: number, projectId?: number): Promise<BudgetScopeStatus[]> {
  const userLimit = await getUserBudget(db, userId);
  const userSpent = await userSpend(db, userId);
  const scopes: BudgetScopeStatus[] = [
    {
      scope: 'user',
      limit: userLimit,
      spent: userSpent,
      remaining: userLimit === null ? null : userLimit - userSpent,
    },
  ];
  if (projectId !== undefined) {
    const limit = await getProjectBudget(db, projectId);
    const spent = await projectSpend(db, projectId);
    scopes.push({ scope: 'project', limit, spent, remaining: limit === null ? null : limit - spent });
  }
  return scopes;
}

/** Warnings for every scope that reached or neared its configured budget. */
export function budgetWarnings(statuses: BudgetScopeStatus[], language: Language): string[] {
  const warnings: string[] = [];
  for (const s of statuses) {
    if (s.limit === null || s.limit <= 0) continue;
    const label = s.scope === 'user'
      ? (language === 'ar' ? 'المستخدم' : 'user')
      : (language === 'ar' ? 'المشروع' : 'project');
    const pct = Math.round((s.spent / s.limit) * 100);
    if (s.spent >= s.limit) {
      warnings.push(
        language === 'ar'
          ? `بلغت مصروفات ${label} حد الميزانية (المصروف ${s.spent.toFixed(2)} من ${s.limit.toFixed(2)} رصيداً — ${pct}%)`
          : `${label} spending reached its budget limit (spent ${s.spent.toFixed(2)} of ${s.limit.toFixed(2)} credits — ${pct}%)`
      );
    } else if (s.spent >= s.limit * BUDGET_WARN_RATIO) {
      warnings.push(
        language === 'ar'
          ? `اقترب استهلاك ميزانية ${label} من حده (${pct}%)`
          : `${label} budget consumption is approaching its limit (${pct}%)`
      );
    }
  }
  return warnings;
}

/**
 * Rough pre-execution cost estimate for a prompt against a model's published
 * rates. Output size is assumed to be at least the size of the input, which
 * is deliberately conservative (over-estimates cheap short answers).
 */
export function estimateCostCredits(promptText: string, model: ModelInfo): number {
  const tokensIn = estimateTokens(promptText);
  const estTokensOut = Math.max(80, tokensIn);
  return (tokensIn / 1000) * model.costPer1kIn + (estTokensOut / 1000) * model.costPer1kOut;
}
