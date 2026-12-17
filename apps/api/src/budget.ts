import { DatabaseSync } from 'node:sqlite';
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

export function getUserBudget(db: DatabaseSync, userId: number): number | null {
  const row = db
    .prepare('SELECT budget_credits FROM users WHERE id = ?')
    .get(userId) as { budget_credits: number | null } | undefined;
  if (!row) throw new HttpError(404, 'User not found');
  return row.budget_credits ?? null;
}

export function setUserBudget(db: DatabaseSync, userId: number, budget: number | null): void {
  assertBudgetValue(budget);
  const row = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!row) throw new HttpError(404, 'User not found');
  db.prepare('UPDATE users SET budget_credits = ? WHERE id = ?').run(budget, userId);
}

export function getProjectBudget(db: DatabaseSync, projectId: number): number | null {
  const row = db
    .prepare('SELECT budget_credits FROM projects WHERE id = ?')
    .get(projectId) as { budget_credits: number | null } | undefined;
  if (!row) throw new HttpError(404, 'Project not found');
  return row.budget_credits ?? null;
}

export function setProjectBudget(db: DatabaseSync, projectId: number, budget: number | null): void {
  assertBudgetValue(budget);
  const row = db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId);
  if (!row) throw new HttpError(404, 'Project not found');
  db.prepare('UPDATE projects SET budget_credits = ? WHERE id = ?').run(budget, projectId);
}

/** Total credits spent by a user across all usage events. */
export function userSpend(db: DatabaseSync, userId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_credits), 0) AS spent FROM usage_events WHERE user_id = ?')
    .get(userId) as { spent: number };
  return row.spent;
}

/** Total credits spent inside one project (assistant messages of its conversations). */
export function projectSpend(db: DatabaseSync, projectId: number): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(m.cost_credits), 0) AS spent
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.project_id = ?`
    )
    .get(projectId) as { spent: number };
  return row.spent;
}

/** Current per-scope budget status: the user always, the project when given. */
export function budgetStatus(db: DatabaseSync, userId: number, projectId?: number): BudgetScopeStatus[] {
  const userLimit = getUserBudget(db, userId);
  const userSpent = userSpend(db, userId);
  const scopes: BudgetScopeStatus[] = [
    {
      scope: 'user',
      limit: userLimit,
      spent: userSpent,
      remaining: userLimit === null ? null : userLimit - userSpent,
    },
  ];
  if (projectId !== undefined) {
    const limit = getProjectBudget(db, projectId);
    const spent = projectSpend(db, projectId);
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
