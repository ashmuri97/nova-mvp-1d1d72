import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { runSandboxedCode, SANDBOX_LIMITS, SandboxOutcome } from './sandbox.js';

/**
 * Development Studio service (Phase 5, tranche 1): run a code snippet in
 * the sandbox for a project, with honest accounting.
 *
 * Execution is local and deterministic — no model provider is involved, so
 * the cost is genuinely zero credits. It is still recorded as a
 * `usage_events` row (task_kind "code_execution", cost 0) so the usage
 * summary shows code runs without pretending they cost anything, and an
 * `audit_log` row (`code.run`) keeps accountability for what was executed.
 *
 * Runs are transient: nothing is stored as an artifact. The snippet and its
 * output live only in the response (and the audit row's summary line).
 */
export interface RunCodeInput {
  code?: unknown;
  timeoutMs?: unknown;
}

export interface CodeRunReport extends SandboxOutcome {
  /** The sandbox is local: cost is always 0 and is reported, not hidden. */
  cost: { credits: number; accountedTaskKind: 'code_execution' };
}

export async function runProjectCode(
  db: DataStore,
  userId: number,
  projectId: number,
  input: RunCodeInput
): Promise<CodeRunReport> {
  if (typeof input.code !== 'string' || input.code.trim().length === 0) {
    throw new HttpError(400, 'code is required');
  }
  if (input.code.length > SANDBOX_LIMITS.maxCodeChars) {
    throw new HttpError(400, `code must be at most ${SANDBOX_LIMITS.maxCodeChars} characters`);
  }
  let timeoutMs: number | undefined;
  if (input.timeoutMs !== undefined) {
    if (typeof input.timeoutMs !== 'number' || !Number.isInteger(input.timeoutMs) || input.timeoutMs < 1) {
      throw new HttpError(400, 'timeoutMs must be a positive integer');
    }
    if (input.timeoutMs > SANDBOX_LIMITS.maxTimeoutMs) {
      throw new HttpError(400, `timeoutMs must be at most ${SANDBOX_LIMITS.maxTimeoutMs}`);
    }
    timeoutMs = input.timeoutMs;
  }

  const outcome = runSandboxedCode(input.code, timeoutMs);

  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, 0, 0, 0, ?)',
    [userId, 'nova-local', 'sandbox-vm', 'code_execution', outcome.durationMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'code.run',
    `project ${projectId}: ${outcome.ok ? 'completed' : 'failed'} in ${outcome.durationMs}ms` +
      (outcome.error ? ` (${outcome.error.kind}: ${outcome.error.message.slice(0, 120)})` : ''),
  ]);

  return { ...outcome, cost: { credits: 0, accountedTaskKind: 'code_execution' } };
}
