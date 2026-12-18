import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase } from './db.js';
import { DataStore } from './store/types.js';
import { openPostgresStore } from './store/postgres.js';
import { createDefaultGateway } from './gateway/registry.js';
import { createDefaultImageGateway } from './gateway/image-registry.js';
import { buildRouter } from './routes/routes.js';
import { startSchedulerTimer } from './workflows/schedules.js';
import { startBillingTimer } from './billing.js';
import { startBackupTimer } from './backups.js';
import { observeRequest, recordServerError } from './observability.js';
import { originRejection, parseAllowedOrigins } from './origin.js';
import { HttpError, readBody, sendJson, RequestContext } from './router.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'public');

// Driver selection: SQLite (default, zero-config) or Postgres via
// NOVA_DB_DRIVER=postgres. Top-level await is fine (ESM, ES2022 target).
async function openStore(): Promise<DataStore> {
  if (process.env.NOVA_DB_DRIVER !== 'postgres') return openDatabase();
  try {
    return await openPostgresStore();
  } catch (err) {
    console.error('[nova] Failed to open the Postgres store. Is the "pg" package installed and NOVA_PG_URL / DATABASE_URL set?');
    console.error(`[nova] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
const db = await openStore();
const gateway = createDefaultGateway();
const imageGateway = createDefaultImageGateway();
const router = buildRouter(db, gateway, imageGateway);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function securityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function serveStatic(pathname: string, res: ServerResponse): boolean {
  if (!pathname.startsWith('/')) return false;
  if (pathname.startsWith('/api/')) return false;
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) return false;
  const finalPath = existsSync(filePath) && statSync(filePath).isFile() ? filePath : join(PUBLIC_DIR, 'index.html');
  if (!existsSync(finalPath)) return false;
  const ext = extname(finalPath);
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': ext === '.html' ? 'no-cache' : 'max-age=3600' });
  res.end(readFileSync(finalPath));
  return true;
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const method = (req.method || 'GET').toUpperCase();
  // Observability (tranche 7): every request — API, static, 404 — enters the
  // in-memory counters here and settles on finish/close with its final
  // status code. No user attribution (auth happens inside the handlers).
  observeRequest(method, url.pathname, res);
  securityHeaders(res);

  try {
    // CSRF/origin hardening (tranche 3): a state-changing request that
    // DECLARES a browser Origin unlike this deployment answers a named
    // 403 here, before any route runs, and writes an anonymous audit
    // row (user_id NULL — the refusal precedes authentication). No
    // Origin header (curl, server-side clients) changes nothing; GET/
    // HEAD/OPTIONS are exempt (src/origin.ts states the whole rule).
    const originReason = originRejection(method, req.headers, parseAllowedOrigins(process.env.NOVA_ALLOWED_ORIGINS));
    if (originReason) {
      try {
        await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (NULL, ?, ?)', [
          'request.origin_rejected', `${method} ${url.pathname}: ${originReason}`,
        ]);
      } catch { /* the refusal itself is not hostage to the audit write */ }
      sendJson(res, 403, { error: originReason });
      return;
    }

    if (method === 'GET' || method === 'HEAD') {
      if (serveStatic(url.pathname, res)) return;
    }

    const match = router.match(method, url.pathname);
    if (!match) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    const body = method === 'POST' || method === 'PUT' || method === 'PATCH' ? await readBody(req) : undefined;
    const ctx: RequestContext = {
      req,
      res,
      method,
      path: url.pathname,
      params: match.params,
      query: url.searchParams,
      body,
    };
    const result = await match.handler(ctx);
    // Streaming (SSE) and binary download handlers write the response
    // themselves; only wrap results that have not been sent yet.
    if (!res.headersSent) {
      sendJson(res, 200, result);
    }
  } catch (err) {
    if (!res.headersSent) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        console.error(`[nova] unhandled error on ${method} ${url.pathname}:`, err);
        recordServerError(method, url.pathname, err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { error: 'Internal server error' });
      }
    } else {
      try { res.end(); } catch { /* connection already gone */ }
    }
  }
});

/**
 * Bind with EADDRINUSE retries. Exported so the regression test
 * (test/listenretry.test.ts) can drive it on its own Server instances.
 *
 * The subtle bug this fixes: server.listen(port, host, cb) registers cb as a
 * one-shot 'listening' listener, and a FAILED attempt never removes it. So a
 * bind that succeeds after N retries fires N+1 stale callbacks — the startup
 * banner printed once per attempt and, far worse, the scheduler/billing/backup
 * timers started once per attempt too (N sweeps per minute, and with the
 * async Postgres driver a real duplicate-fire window on due schedules,
 * renewals and backups). Dropping the stale 'listening' listeners before
 * every attempt keeps exactly one.
 */
export function bindWithRetry(
  srv: Server,
  port: number,
  host: string,
  remainingRetries: number,
  onReady: (actualPort: number) => void,
  onFatal: (message: string) => void
): void {
  srv.removeAllListeners('listening');
  srv.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && remainingRetries > 0) {
      console.warn(`Port ${port} is in use, trying ${port + 1}...`);
      bindWithRetry(srv, port + 1, host, remainingRetries - 1, onReady, onFatal);
    } else {
      onFatal(`NOVA API failed to listen on ${host}:${port}: ${err.message}`);
    }
  });
  srv.listen(port, host, () => {
    const addr = srv.address();
    onReady(addr && typeof addr === 'object' ? addr.port : port);
  });
}

/** Start listening only when run directly — tests import the server and bind their own port. */
function startListening(port: number, remainingRetries: number): void {
  bindWithRetry(
    server,
    port,
    HOST,
    remainingRetries,
    (actualPort) => {
      console.log(`NOVA AI STUDIO API listening on http://${HOST}:${actualPort}`);
      console.log(`Model gateway: ${gateway.listDescriptors().map((m) => `${m.id}${m.enabled ? '' : ' (disabled)'}`).join(', ')}`);
      // Scheduled tasks: an in-process 1-minute sweep fires due schedules.
      // It lives and dies with this process — while the server is down,
      // nothing fires, and missed windows are never backfilled.
      startSchedulerTimer(db, gateway);
      // Billing renewals ride the same honesty: an in-process 1-minute sweep
      // grants due plan renewals. Downtime skips whole intervals (one grant
      // at the next tick, never a backfill), and there is no payment
      // processing anywhere — the sweep grants bookkeeping credits only.
      startBillingTimer(db);
      // Optional scheduled backups: opt-in via NOVA_BACKUP_INTERVAL_MIN
      // (disabled unless set). The dumps land on the same disk as the database
      // (NOVA_BACKUP_DIR), the timer dies with the process, and missed windows
      // are never backfilled — the same honesty as the sweeps above.
      startBackupTimer(db);
    },
    (message) => {
      console.error(message);
      process.exit(1);
    }
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startListening(PORT, 10);
}

export { server };
