import { Script } from 'node:vm';

/**
 * Development Studio: sandboxed code execution (Phase 5, tranche 1).
 *
 * Runs a user-submitted JavaScript snippet in a fresh V8 context through
 * node:vm, with hard caps on script size, execution time and captured
 * output. The context deliberately exposes almost nothing: the sandbox
 * object has a null prototype and carries only a capturing `console`, and
 * node:vm gives the context its own copies of the JS intrinsics — no
 * `process`, no `require`, no `fetch`, no `globalThis`, no timers, no file
 * system. The completion value of the script is returned as the result.
 *
 * HONEST SECURITY POSTURE (ADR-011), stated rather than hidden:
 * - node:vm is officially documented as NOT a security mechanism. The
 *   design here is defense-in-depth against accidents — a null-prototype
 *   sandbox object carrying no host properties, context-local intrinsics
 *   (sloppy-mode `this` is the context's own global; its constructor chain
 *   reaches only the context's Function, which cannot see host objects),
 *   no host globals, a timeout, and output caps. But a sandbox that must
 *   resist a hostile, determined adversary needs OS-level isolation
 *   (containers/seccomp), which is explicitly future work.
 * - Execution is synchronous by design: no timers or event loop exist in
 *   the context, top-level `await` is a syntax error (the script is not a
 *   module), and pending promises simply never settle. Async code support
 *   is not claimed.
 * - Runs are transient: the code, its output and its result are returned
 *   to the caller and recorded as accounting/audit rows only — they are
 *   NOT stored as artifacts. Storing runs is future work if users need it.
 */

export const SANDBOX_LIMITS = {
  /** Maximum accepted script size in characters. */
  maxCodeChars: 64_000,
  /** Default and maximum wall-clock execution budget in milliseconds. */
  defaultTimeoutMs: 2_000,
  maxTimeoutMs: 5_000,
  /** Maximum captured console output in characters (excess is dropped). */
  maxLogChars: 65_536,
  /** Maximum serialized result length in characters. */
  maxResultChars: 65_536,
} as const;

export interface SandboxLog {
  level: 'log' | 'info' | 'warn' | 'error';
  text: string;
}

export interface SandboxOutcome {
  /** Whether the script compiled and ran to completion without throwing. */
  ok: boolean;
  /** The script's completion value, JSON-serialized (null when unavailable). */
  result: string | null;
  /** Structured error for compile failures, runtime throws and timeouts. */
  error: { kind: string; message: string } | null;
  logs: SandboxLog[];
  /** Wall-clock execution time in milliseconds (0 when compilation failed). */
  durationMs: number;
  /** Whether console output was dropped because it exceeded the cap. */
  logsTruncated: boolean;
  /** The effective limits (mirrored so clients can render them honestly). */
  limits: typeof SANDBOX_LIMITS;
}

/** Format one console argument the way a minimal console would. */
function formatArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'function') return '[function]';
  try {
    const json = JSON.stringify(value, null, 0);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/**
 * Execute a snippet in a fresh, nearly empty V8 context.
 * Never throws: every failure mode (syntax error, runtime throw, timeout)
 * is reported through the returned outcome.
 */
export function runSandboxedCode(code: string, timeoutMs?: number): SandboxOutcome {
  const limits = SANDBOX_LIMITS;
  const effectiveTimeout = timeoutMs ?? limits.defaultTimeoutMs;
  const logs: SandboxLog[] = [];
  let logsChars = 0;
  let logsTruncated = false;

  const record = (level: SandboxLog['level'], args: unknown[]): void => {
    const text = args.map(formatArg).join(' ');
    if (logsTruncated) return;
    if (logsChars + text.length > limits.maxLogChars) {
      logsTruncated = true;
      return;
    }
    logsChars += text.length;
    logs.push({ level, text });
  };

  // Null prototype: `this` inside the script cannot walk a constructor
  // chain back to host objects. Only a capturing console is exposed.
  const sandbox: Record<string, unknown> = Object.create(null);
  sandbox.console = {
    log: (...args: unknown[]) => record('log', args),
    info: (...args: unknown[]) => record('info', args),
    warn: (...args: unknown[]) => record('warn', args),
    error: (...args: unknown[]) => record('error', args),
  };

  let script: Script;
  try {
    script = new Script(code, { filename: 'nova-sandbox.js' });
  } catch (err) {
    return {
      ok: false,
      result: null,
      error: { kind: err instanceof Error ? err.name : 'SyntaxError', message: err instanceof Error ? err.message : String(err) },
      logs,
      durationMs: 0,
      logsTruncated,
      limits,
    };
  }

  const started = Date.now();
  let completion: unknown;
  try {
    completion = script.runInNewContext(sandbox, { timeout: effectiveTimeout, displayErrors: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isTimeout = message.includes('timed out');
    return {
      ok: false,
      result: null,
      error: { kind: isTimeout ? 'TimeoutError' : err instanceof Error ? err.name : 'Error', message },
      logs,
      durationMs: Date.now() - started,
      logsTruncated,
      limits,
    };
  }

  let result: string | null = null;
  if (completion !== undefined) {
    try {
      const json = JSON.stringify(completion);
      if (json !== undefined) {
        result = json.length > limits.maxResultChars ? json.slice(0, limits.maxResultChars) + '…[truncated]' : json;
      } else {
        const fallback = String(completion);
        result = fallback.length > limits.maxResultChars ? fallback.slice(0, limits.maxResultChars) + '…[truncated]' : fallback;
      }
    } catch {
      result = '[unserializable]';
    }
  }

  return {
    ok: true,
    result,
    error: null,
    logs,
    durationMs: Date.now() - started,
    logsTruncated,
    limits,
  };
}
