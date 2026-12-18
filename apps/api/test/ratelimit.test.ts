import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { HttpError, type RequestContext } from '../src/router.js';
import {
  rateLimitTier, consumeRateLimit, enforceRateLimit, resetRateLimits, clientIp,
} from '../src/ratelimit.js';

/**
 * Scale & Governance, tranche 2: rate limiting (Phase 7).
 *
 * Coverage: the live env-backed tier configuration (defaults, overrides, 0
 * disables, invalid falls back), the fixed-window counter with an injected
 * clock (exhaustion, retry-after, window reset, key independence), the
 * client-IP resolution order, the honest 429, and one HTTP deployment test
 * where register+login share one per-IP budget, every authenticated request
 * consumes the user's budget, an invalid token still answers 401 (limits
 * never shadow authentication), and a second user keeps their own budget.
 */

const AUTH_KEY = 'NOVA_RATE_LIMIT_AUTH_PER_MIN';
const API_KEY = 'NOVA_RATE_LIMIT_API_PER_MIN';

function cleanEnv(): void {
  delete process.env[AUTH_KEY];
  delete process.env[API_KEY];
}

// ---------- configuration ----------

test('tier configuration is live: defaults, env overrides, 0 disables, invalid falls back', () => {
  cleanEnv();
  resetRateLimits();
  assert.deepEqual(rateLimitTier('auth'), { limit: 10, windowMs: 60_000 });
  assert.deepEqual(rateLimitTier('api'), { limit: 120, windowMs: 60_000 });

  process.env[AUTH_KEY] = '5';
  assert.equal(rateLimitTier('auth').limit, 5, 'env is read per call');
  process.env[AUTH_KEY] = 'abc';
  assert.equal(rateLimitTier('auth').limit, 10, 'invalid input never disables protection silently');
  process.env[AUTH_KEY] = '-3';
  assert.equal(rateLimitTier('auth').limit, 10);
  process.env[AUTH_KEY] = '0';
  assert.equal(rateLimitTier('auth').limit, 0, 'zero disables the tier, explicitly');
  assert.equal(consumeRateLimit('auth', 'ip:x').allowed, true, 'a disabled tier consumes nothing');
  cleanEnv();
});

// ---------- the counter ----------

test('the fixed window allows the limit then refuses with an honest retry-after, and resets', () => {
  cleanEnv();
  resetRateLimits();
  process.env[AUTH_KEY] = '3';
  const t0 = 1_000_000;
  assert.deepEqual(consumeRateLimit('auth', 'ip:a', t0), { allowed: true, remaining: 2, retryAfterMs: 0 });
  assert.deepEqual(consumeRateLimit('auth', 'ip:a', t0 + 1), { allowed: true, remaining: 1, retryAfterMs: 0 });
  assert.deepEqual(consumeRateLimit('auth', 'ip:a', t0 + 2), { allowed: true, remaining: 0, retryAfterMs: 0 });
  const refused = consumeRateLimit('auth', 'ip:a', t0 + 3);
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterMs, 60_000 - 3, 'retry-after is the window remainder');

  // Inside the same window every further try is refused (no accidental reset).
  assert.equal(consumeRateLimit('auth', 'ip:a', t0 + 30_000).allowed, false);

  // The window resets: at exactly windowStart + windowMs a new window begins.
  const fresh = consumeRateLimit('auth', 'ip:a', t0 + 60_000);
  assert.deepEqual(fresh, { allowed: true, remaining: 2, retryAfterMs: 0 });
  cleanEnv();
});

test('keys are independent and resetRateLimits clears everything', () => {
  cleanEnv();
  resetRateLimits();
  process.env[API_KEY] = '2';
  for (let i = 0; i < 2; i++) consumeRateLimit('api', 'user:1');
  assert.equal(consumeRateLimit('api', 'user:1').allowed, false, 'user 1 is out of budget');
  assert.equal(consumeRateLimit('api', 'user:2').allowed, true, 'user 2 keeps their own budget');
  assert.equal(consumeRateLimit('auth', 'ip:user-1-shared-name').allowed, true, 'tiers never share buckets');
  resetRateLimits();
  assert.equal(consumeRateLimit('api', 'user:1').allowed, true, 'a reset starts clean');
  cleanEnv();
});

// ---------- the guard ----------

test('enforceRateLimit admits within budget and throws the honest 429 outside it', () => {
  cleanEnv();
  resetRateLimits();
  process.env[AUTH_KEY] = '1';
  enforceRateLimit('auth', 'ip:z'); // no throw
  const isRate429 = (err: unknown): boolean =>
    err instanceof HttpError && err.status === 429 && /rate limit exceeded — try again in \d+ seconds/.test(err.message);
  assert.throws(() => enforceRateLimit('auth', 'ip:z'), isRate429);
  cleanEnv();
});

test('clientIp prefers the first forwarded value, else the socket address', () => {
  // A minimal stand-in carrying exactly the fields clientIp reads; cast
  // once instead of fabricating a full IncomingMessage.
  const mk = (headers: Record<string, unknown>, remote: string): RequestContext =>
    ({ req: { headers, socket: { remoteAddress: remote } } } as unknown as RequestContext);
  assert.equal(clientIp(mk({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }, '9.9.9.9')), '1.2.3.4');
  assert.equal(clientIp(mk({ 'x-forwarded-for': '  ' }, '9.9.9.9')), '9.9.9.9', 'an empty header is not an IP');
  assert.equal(clientIp(mk({}, '192.168.1.5')), '192.168.1.5');
  assert.equal(clientIp(mk({}, '')), 'unknown', 'a missing socket address is stated, never invented');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-ratelimit-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  // No cleanEnv here: the runner can fire this root hook while a later async
  // test is still in flight, which would strip its env mid-request. The last
  // test cleans the env itself on the way out.
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('rate limits over HTTP: shared anonymous budget, per-user budget, 401 before limits', async () => {
  // Set here, not at module level: the unit tests above clean the env, and
  // the tier configuration is read live per request anyway.
  process.env[AUTH_KEY] = '4';
  process.env[API_KEY] = '6';
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stamp = Date.now();
  const jsonHeaders = { 'Content-Type': 'application/json' };

  // The per-IP anonymous budget is 4: one valid registration (200), three
  // invalid ones (400) — all consume — then the 5th is a 429, and login
  // shares the same budget (alternating endpoints gains nothing).
  const regOk = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ email: `rl-admin-${stamp}@nova.test`, password: 'password-123', name: 'مدير الحدود' }),
  });
  assert.equal(regOk.status, 200);
  const { token } = (await regOk.json()) as { token: string };
  for (let i = 0; i < 3; i++) {
    const bad = await fetch(`${base}/api/auth/register`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ email: `rl-bad-${i}-${stamp}@nova.test`, password: 'short' }),
    });
    assert.equal(bad.status, 400, 'invalid registrations answer 400 and still consume');
  }
  const limited = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ email: `rl-admin-${stamp}@nova.test`, password: 'password-123' }),
  });
  assert.equal(limited.status, 429, 'the shared register+login budget is exhausted');
  const limitedBody = (await limited.json()) as { error: string };
  assert.match(limitedBody.error, /rate limit exceeded — try again in \d+ seconds/);

  // The per-user budget is 6 and is consumed by every authenticated
  // request; the exhausted anonymous tier did NOT block a valid session.
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${base}/api/me`, { headers: authHeaders });
    assert.equal(res.status, 200, `request ${i + 1}/6 within budget`);
  }
  const throttled = await fetch(`${base}/api/me`, { headers: authHeaders });
  assert.equal(throttled.status, 429, 'the 7th request in the window is throttled');
  const throttledBody = (await throttled.json()) as { error: string };
  assert.match(throttledBody.error, /rate limit exceeded/);

  // An invalid token answers 401 even while budgets are exhausted: the
  // limits never shadow authentication, and anonymous garbage consumes
  // nothing from anyone's user bucket.
  const badToken = await fetch(`${base}/api/me`, { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer not-a-token' } });
  assert.equal(badToken.status, 401);

  // Configuration is live: disabling the anonymous tier by env lets a
  // second user register, and their per-user budget starts fresh.
  process.env[AUTH_KEY] = '0';
  const regSecond = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ email: `rl-second-${stamp}@nova.test`, password: 'password-123', name: 'مستخدم ثانٍ' }),
  });
  assert.equal(regSecond.status, 200, 'a disabled tier lets the request through');
  const { token: token2 } = (await regSecond.json()) as { token: string };
  const headers2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${token2}` };
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${base}/api/me`, { headers: headers2 });
    assert.equal(res.status, 200, 'the second user has their own budget');
  }
  cleanEnv();
  // Close here, not only in the after() hook: the runner can fire root
  // hooks before this test binds its socket, and a listening server keeps
  // the process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
