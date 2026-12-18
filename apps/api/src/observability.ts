import type { ServerResponse } from 'node:http';

/**
 * Observability (Phase 7, tranche 7): the platform's OWN request metrics,
 * in-memory and in-process, with no external dependencies and no pretense.
 *
 * Design decision, stated honestly: everything lives in module-level memory.
 * A request metric is written on EVERY HTTP request — API calls, static
 * files, 404s alike — and persisting that would mean a database write per
 * request, which this tranche deliberately avoids (the same trade-off the
 * rate limiter makes). The consequence is the core limitation: a restart
 * wipes every counter and ring. There is no Prometheus endpoint, no
 * OpenTelemetry export and no external sink — the admin reads JSON over an
 * admin-only route or not at all.
 *
 * What is recorded:
 *  - a request COUNTER (total) split by status class (2xx/3xx/4xx/5xx) and
 *    an IN-FLIGHT gauge (begins at observeRequest, ends on the response's
 *    finish OR close event — an aborted connection still settles the gauge);
 *  - a ring of the 200 MOST RECENT requests (method, path, status,
 *    durationMs, ts), newest first;
 *  - a ring of the 50 MOST RECENT UNHANDLED server errors — the non-HttpError
 *    500s server.ts already console.errors — so an administrator finally
 *    sees them (superseding the admin console's old "no general error log"
 *    gap, in memory only).
 *
 * Deliberately NOT recorded: user attribution (authentication happens inside
 * the route handlers, after observation begins — correlating a request with
 * its user would duplicate the auth lookup on every request), request bodies
 * and query strings (paths only), and per-route aggregates (the ring gives
 * the raw truth; anyone can read it and group it however they like).
 */

const MAX_RECENT_REQUESTS = 200;
const MAX_SERVER_ERRORS = 50;

export interface RequestRecord {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  ts: string;
}

export interface ServerErrorRecord {
  ts: string;
  method: string;
  path: string;
  message: string;
}

export interface Metrics {
  startedAt: string;
  uptimeSeconds: number;
  memory: { rssMB: number; heapUsedMB: number };
  requests: {
    total: number;
    inFlight: number;
    status2xx: number;
    status3xx: number;
    status4xx: number;
    status5xx: number;
  };
  recentRequests: RequestRecord[];
  serverErrors: ServerErrorRecord[];
}

/** Module-load time: effectively when this API process booted. */
const STARTED_AT = new Date().toISOString();

let recentRequests: RequestRecord[] = [];
let serverErrors: ServerErrorRecord[] = [];
const counters = { total: 0, inFlight: 0, status2xx: 0, status3xx: 0, status4xx: 0, status5xx: 0 };

function statusClass(status: number): 'status2xx' | 'status3xx' | 'status4xx' | 'status5xx' {
  if (status >= 500) return 'status5xx';
  if (status >= 400) return 'status4xx';
  if (status >= 300) return 'status3xx';
  return 'status2xx';
}

/**
 * Observe ONE HTTP request: bump the in-flight gauge immediately and settle
 * it when the response finishes OR the connection closes (whichever comes
 * first — a settled flag makes double delivery harmless). The status code is
 * read off the response at that moment, so every path the server can take
 * (static file, 404, handler result, HttpError, unhandled 500) lands in the
 * same counters honestly.
 */
export function observeRequest(method: string, path: string, res: ServerResponse): void {
  counters.inFlight += 1;
  const started = Date.now();
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    counters.inFlight -= 1;
    counters.total += 1;
    counters[statusClass(res.statusCode)] += 1;
    recentRequests.unshift({
      method,
      path,
      status: res.statusCode,
      durationMs: Date.now() - started,
      ts: new Date().toISOString(),
    });
    if (recentRequests.length > MAX_RECENT_REQUESTS) {
      recentRequests = recentRequests.slice(0, MAX_RECENT_REQUESTS);
    }
  };
  res.once('finish', settle);
  res.once('close', settle);
}

/**
 * Record an UNHANDLED server error — the non-HttpError 500s the server
 * already logs to stderr. HttpError responses (4xx/402/etc.) are the API's
 * own honest answers, not errors, and never land here.
 */
export function recordServerError(method: string, path: string, message: string): void {
  serverErrors.unshift({ ts: new Date().toISOString(), method, path, message });
  if (serverErrors.length > MAX_SERVER_ERRORS) {
    serverErrors = serverErrors.slice(0, MAX_SERVER_ERRORS);
  }
}

/** A point-in-time snapshot of the in-memory state (newest rings first). */
export function getMetrics(): Metrics {
  const mem = process.memoryUsage();
  return {
    startedAt: STARTED_AT,
    uptimeSeconds: process.uptime(),
    memory: {
      rssMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMB: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
    },
    requests: { ...counters },
    recentRequests: [...recentRequests],
    serverErrors: [...serverErrors],
  };
}

/**
 * Test-only escape hatch: wipe the in-memory state back to zeros. The live
 * server never calls this — there is no reset route (an admin cannot erase
 * the truth), and a restart is the only real reset.
 */
export function resetObservability(): void {
  recentRequests = [];
  serverErrors = [];
  counters.total = 0;
  counters.inFlight = 0;
  counters.status2xx = 0;
  counters.status3xx = 0;
  counters.status4xx = 0;
  counters.status5xx = 0;
}
