import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { openDatabase } from '../src/db.js';
import type { DataStore } from '../src/store/types.js';
import { parseAllowedOrigins, originRejection } from '../src/origin.js';

/**
 * Quality & Security, tranche 3: CSRF/origin hardening (Phase 8).
 *
 * Coverage: the pure boundary check at the unit level (safe methods and
 * header-less clients exempt, same-host default matching with scheme
 * insensitivity and default-port normalization, X-Forwarded-Host first
 * value, the literal Origin "null", the authoritative
 * NOVA_ALLOWED_ORIGINS allowlist) and the same rule over the wire: a
 * named 403 BEFORE any route runs (no token needed to be refused), an
 * anonymous audit row (request.origin_rejected, user_id NULL),
 * nothing stored, and legitimate same-origin and non-browser clients
 * working exactly as before.
 *
 * Honest scope (stated, not hidden): the Bearer-token API already
 * mitigates classic CSRF structurally (no cookies anywhere); this is
 * defense in depth ahead of any future cookie auth. It checks the
 * DECLARED Origin only — a header-controlling client can always lie
 * by omission. HTTP tests use raw node:http requests because fetch
 * forbids setting the Origin and Host headers.
 */

// The HTTP test's server opens this temp database. Set BEFORE the dynamic
// import of the server below and never cleaned up mid-suite.
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-origin-')), 'nova.db');
const { server } = await import('../src/server.js');

let BASE = 'http://127.0.0.1:0';
let auditDb: DataStore;

/** A raw HTTP request with full header control (Origin/Host are forbidden
 *  in fetch, so this suite talks to the socket directly). */
function raw(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; data: { [k: string]: unknown } }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headersWithBody: Record<string, string> = { ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers };
    const req = request(`${BASE}${path}`, { method, headers: headersWithBody }, (res) => {
      let buf = '';
      res.on('data', (c: Buffer) => { buf += c.toString('utf8'); });
      res.on('end', () => {
        let data: { [k: string]: unknown } = {};
        try { data = JSON.parse(buf) as { [k: string]: unknown }; } catch { /* empty body */ }
        resolve({ status: res.statusCode ?? 0, data });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

before(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        BASE = `http://127.0.0.1:${addr.port}`;
        resolve();
      } else {
        reject(new Error('Failed to determine server port'));
      }
    });
  });
  // A second connection to the same file, to observe the audit rows the
  // server writes — the audit is part of the contract under test.
  auditDb = openDatabase();
});

after(async () => {
  delete process.env.NOVA_ALLOWED_ORIGINS;
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---------- unit: parseAllowedOrigins ----------

test('parseAllowedOrigins: undefined and blank values mean the same-host default', () => {
  assert.deepEqual(parseAllowedOrigins(undefined), []);
  assert.deepEqual(parseAllowedOrigins(''), []);
  assert.deepEqual(parseAllowedOrigins('   '), []);
  assert.deepEqual(parseAllowedOrigins(' , , '), []);
});

test('parseAllowedOrigins: entries are trimmed, lowercased and empty entries dropped', () => {
  const parsed = parseAllowedOrigins('  HTTPS://Partner.EXAMPLE  , http://other.example:8080 ,, ');
  assert.deepEqual(parsed, ['https://partner.example', 'http://other.example:8080']);
});

// ---------- unit: originRejection (default same-host mode) ----------

test('safe methods are exempt: a cross-origin GET/HEAD/OPTIONS is never refused', () => {
  const headers = { origin: 'http://evil.example', host: '127.0.0.1:8787' };
  assert.equal(originRejection('GET', headers, []), null);
  assert.equal(originRejection('HEAD', headers, []), null);
  assert.equal(originRejection('OPTIONS', headers, []), null);
});

test('a state-changing request with no Origin header changes nothing for non-browser clients', () => {
  assert.equal(originRejection('POST', { host: '127.0.0.1:8787' }, []), null);
  assert.equal(originRejection('DELETE', { host: '127.0.0.1:8787' }, []), null);
  // An empty or whitespace-only Origin is treated as absent, not refused.
  assert.equal(originRejection('POST', { origin: '', host: 'a.example' }, []), null);
  assert.equal(originRejection('POST', { origin: '   ', host: 'a.example' }, []), null);
});

test('same-host origins pass: scheme-insensitive, case-insensitive, default ports normalized', () => {
  assert.equal(originRejection('POST', { origin: 'http://127.0.0.1:8787', host: '127.0.0.1:8787' }, []), null);
  // The scheme is deliberately not compared (a proxy's scheme is not
  // knowable server-side).
  assert.equal(originRejection('POST', { origin: 'https://127.0.0.1:8787', host: '127.0.0.1:8787' }, []), null);
  // URL parsing lowercases and strips default ports on the origin side;
  // stripDefaultPort handles the same on the host side.
  assert.equal(originRejection('POST', { origin: 'HTTP://A.EXAMPLE', host: 'a.example' }, []), null);
  assert.equal(originRejection('POST', { origin: 'https://a.example', host: 'a.example:443' }, []), null);
  assert.equal(originRejection('POST', { origin: 'http://a.example', host: 'a.example:80' }, []), null);
});

test('a cross-origin declared Origin on a state-changing request is refused with a named reason', () => {
  const reason = originRejection('POST', { origin: 'http://evil.example', host: '127.0.0.1:8787' }, []);
  assert.ok(reason !== null);
  assert.match(reason, /origin rejected/);
  assert.match(reason, /evil\.example/);
  assert.match(reason, /NOVA_ALLOWED_ORIGINS/);
});

test('the literal Origin "null" (sandboxed iframe, privacy context) is refused', () => {
  const reason = originRejection('POST', { origin: 'null', host: '127.0.0.1:8787' }, []);
  assert.ok(reason !== null);
  assert.match(reason, /sandboxed/);
});

test('an unparseable Origin never matches the deployment and is refused, not crashed on', () => {
  const reason = originRejection('POST', { origin: 'not a url at all', host: '127.0.0.1:8787' }, []);
  assert.ok(reason !== null);
  assert.match(reason, /origin rejected/);
});

test('X-Forwarded-Host is authoritative when a proxy forwards it: the FIRST value', () => {
  // The public origin matches, so the browser request passes even
  // though the proxy-to-internal Host differs.
  assert.equal(originRejection('POST', {
    origin: 'http://app.example.com',
    host: 'internal-proxy:8787',
    'x-forwarded-host': 'app.example.com, second.example.com',
  }, []), null);
  // A forwarded host that does NOT match the declared origin refuses.
  const reason = originRejection('POST', {
    origin: 'http://evil.example',
    host: 'internal-proxy:8787',
    'x-forwarded-host': 'app.example.com',
  }, []);
  assert.ok(reason !== null);
});

// ---------- unit: originRejection (authoritative allowlist mode) ----------

test('NOVA_ALLOWED_ORIGINS, when set, is the authoritative exact allowlist', () => {
  const allowed = ['https://partner.example', 'http://other.example:8080'];
  // A listed cross-origin partner passes even though it is not the host.
  assert.equal(originRejection('POST', { origin: 'https://partner.example', host: '127.0.0.1:8787' }, allowed), null);
  // The same-host default is GONE in this mode: the deployment's own
  // origin must be listed too — stated, not guessed.
  const reason = originRejection('POST', { origin: 'http://127.0.0.1:8787', host: '127.0.0.1:8787' }, allowed);
  assert.ok(reason !== null);
  assert.match(reason, /NOVA_ALLOWED_ORIGINS/);
  // And Origin "null" matches nothing in the allowlist either.
  assert.ok(originRejection('POST', { origin: 'null', host: '127.0.0.1:8787' }, allowed) !== null);
});

test('allowlist entries match exactly after normalization (case, default ports)', () => {
  const allowed = ['https://PARTNER.example'];
  assert.equal(originRejection('POST', { origin: 'https://partner.example:443', host: 'other.example' }, allowed), null);
  // A near-miss (wrong port) does not match.
  assert.ok(originRejection('POST', { origin: 'https://partner.example:8443', host: 'other.example' }, allowed) !== null);
});

// ---------- HTTP: the rule over the wire ----------

test('HTTP: a cross-origin browser POST is refused with 403 before any route runs, audited, and nothing is stored', async () => {
  const res = await raw('POST', '/api/auth/register', { origin: 'http://evil.example' }, {
    email: 'origin-refused@example.com', password: 'password123', name: 'رفض الأصل',
  });
  assert.equal(res.status, 403);
  assert.match(String(res.data.error), /origin rejected/);
  // The refusal itself is audited anonymously (user_id NULL): the
  // rejection precedes authentication, so there is no user to attribute.
  const rows = await auditDb.get<{ user_id: number | null; action: string; detail: string }>(
    "SELECT user_id, action, detail FROM audit_log WHERE action = 'request.origin_rejected' AND detail LIKE '%/api/auth/register%' LIMIT 1", [],
  );
  assert.ok(rows !== undefined, 'the origin refusal must be audited');
  assert.equal(rows.user_id, null);
  assert.match(rows.detail, /evil\.example/);
  // Nothing was stored: the route never ran.
  const user = await auditDb.get('SELECT id FROM users WHERE email = ?', ['origin-refused@example.com']);
  assert.equal(user, undefined);
});

test('HTTP: a DELETE with a cross-origin Origin is refused 403 even WITHOUT a token — the check precedes auth', async () => {
  const res = await raw('DELETE', '/api/projects/1', { origin: 'http://evil.example' });
  assert.equal(res.status, 403);
  assert.match(String(res.data.error), /origin rejected/);
});

test('HTTP: a same-origin browser POST (Origin matching the bound host) works exactly as before', async () => {
  const res = await raw('POST', '/api/auth/register', { origin: BASE }, {
    email: 'same-origin@example.com', password: 'password123', name: 'نفس الأصل',
  });
  assert.equal(res.status, 200);
  assert.ok(typeof res.data.token === 'string');
});

test('HTTP: a request with NO Origin header (non-browser client) works exactly as before', async () => {
  const res = await raw('POST', '/api/auth/register', {}, {
    email: 'curl-like@example.com', password: 'password123', name: 'بدون أصل',
  });
  assert.equal(res.status, 200);
  assert.ok(typeof res.data.token === 'string');
});

test('HTTP: GET with a cross-origin Origin is exempt (navigation, downloads, OAuth callback unaffected)', async () => {
  const res = await raw('GET', '/api/health', { origin: 'http://evil.example' });
  assert.equal(res.status, 200);
});

test('HTTP: the literal Origin "null" is refused over the wire with the sandboxed reason', async () => {
  const res = await raw('POST', '/api/auth/register', { origin: 'null' }, {
    email: 'null-origin@example.com', password: 'password123', name: 'أصل فارغ',
  });
  assert.equal(res.status, 403);
  assert.match(String(res.data.error), /sandboxed/);
});

test('HTTP: behind a proxy, X-Forwarded-Host carries the public origin and the request passes', async () => {
  const res = await raw('POST', '/api/auth/register', {
    origin: 'http://public.example.com',
    host: 'internal-proxy:8787',
    'x-forwarded-host': 'public.example.com',
  }, {
    email: 'proxy-forwarded@example.com', password: 'password123', name: 'خلف وسيط',
  });
  assert.equal(res.status, 200);
  assert.ok(typeof res.data.token === 'string');
});

test('HTTP: with NOVA_ALLOWED_ORIGINS set, a listed partner passes and the unlisted same-origin is refused', async () => {
  // The environment is read per request (a live switch, like the rate
  // limits), so setting it mid-suite is legitimate.
  process.env.NOVA_ALLOWED_ORIGINS = 'https://partner.example';
  // The listed partner passes although it is not this host.
  const partner = await raw('POST', '/api/auth/register', { origin: 'https://partner.example' }, {
    email: 'partner@example.com', password: 'password123', name: 'شريك',
  });
  assert.equal(partner.status, 200);
  // The deployment's own origin is NOT in the list: the allowlist is
  // authoritative — an operator who sets it must list their own origin.
  const own = await raw('POST', '/api/auth/login', { origin: BASE }, {
    email: 'partner@example.com', password: 'password123',
  });
  assert.equal(own.status, 403);
  assert.match(String(own.data.error), /NOVA_ALLOWED_ORIGINS/);
  // Non-browser clients are still exempt in allowlist mode.
  const bare = await raw('POST', '/api/auth/login', {}, {
    email: 'partner@example.com', password: 'password123',
  });
  assert.equal(bare.status, 200);
  assert.ok(typeof bare.data.token === 'string');
});
