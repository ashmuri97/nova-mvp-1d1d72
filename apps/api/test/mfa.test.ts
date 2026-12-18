import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import {
  registerUser, loginUser, authenticate, getUserById, getMfaEnabled, newMfaEnrollment,
  enableUserMfa, disableUserMfa, startMfaLogin, completeMfaLogin, MFA_CHALLENGE_TTL_MS,
} from '../src/auth.js';
import {
  base32Decode, base32Encode, generateMfaSecret, totpCodeAt, verifyTotpCode, mfaOtpauthUrl,
} from '../src/mfa.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { HttpError } from '../src/router.js';

/**
 * Scale & Governance, tranche 3: TOTP multi-factor authentication (Phase 7).
 *
 * Coverage: the RFC 6238 core (known-answer vectors, base32, drift ±1,
 * replay refusal, malformed input), migration 12 (columns + challenge
 * table + ledger), enrollment (bad code refuses, good code enables,
 * loginUser refuses to bypass), the challenge login (single-use, expired
 * refuses, attempt-capped, code replay refused), disabling (password AND
 * code, never one alone), and one HTTP deployment test for the whole
 * two-step login over the wire. The injectable clock keeps every window
 * boundary deterministic — no sleeps, no flakiness.
 */

/** RFC 6238 appendix B secret: base32 of ASCII "12345678901234567890". */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

const isHttpError = (status: number, match?: RegExp) => (err: unknown): boolean =>
  err instanceof HttpError && err.status === status && (!match || match.test(err.message));

/** A fixed base time for the deterministic tests; steps are derived from it. */
const T0 = 1_700_000_000_000;
const S0 = Math.floor(T0 / 30_000);
const stepMs = 30_000;
const codeAt = (secret: string, step: number): string => totpCodeAt(secret, step);

// ---------- the RFC 6238 core ----------

test('TOTP matches the RFC 6238 known-answer vectors, and secrets are real base32', () => {
  assert.equal(base32Encode(Buffer.from('12345678901234567890')), RFC_SECRET);
  assert.equal(base32Decode(RFC_SECRET).toString(), '12345678901234567890');
  assert.equal(base32Decode(base32Encode(Buffer.from('NOVA'))).toString(), 'NOVA');

  // SHA1 vectors from RFC 6238 appendix B, truncated to 6 digits.
  assert.equal(totpCodeAt(RFC_SECRET, Math.floor(59 / 30)), '287082');
  assert.equal(totpCodeAt(RFC_SECRET, Math.floor(1_111_111_109 / 30)), '081804');
  assert.equal(totpCodeAt(RFC_SECRET, Math.floor(1_111_111_111 / 30)), '050471');
  assert.equal(totpCodeAt(RFC_SECRET, Math.floor(2_000_000_000 / 30)), '279037');

  // Enrollment secrets: 160 bits of entropy in the base32 alphabet, unique.
  const s1 = generateMfaSecret();
  const s2 = generateMfaSecret();
  assert.match(s1, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(s1).length, 20);
  assert.notEqual(s1, s2);

  const url = mfaOtpauthUrl(s1, 'user@test.com');
  assert.match(url, /^otpauth:\/\/totp\/NOVA%3Auser%40test\.com\?/);
  assert.ok(url.includes(`secret=${s1}`) && url.includes('issuer=NOVA'));
  assert.ok(url.includes('algorithm=SHA1') && url.includes('digits=6') && url.includes('period=30'));
});

test('verification accepts exactly ±1 step, refuses garbage, and never accepts a spent code', () => {
  const secret = generateMfaSecret();
  // T0 is step S0; T0 + 30s is S0+1 — a live window at a fixed time.
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0 - 1), T0), S0 - 1, 'previous step (drift −1)');
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0), T0), S0, 'current step');
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0 + 1), T0), S0 + 1, 'next step (drift +1)');
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0 - 2), T0), null, 'two steps back is refused');
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0 + 2), T0), null, 'two steps ahead is refused');

  // Malformed input never reaches the comparison; an invalid secret is refused.
  assert.equal(verifyTotpCode(secret, '12345', T0), null);
  assert.equal(verifyTotpCode(secret, '1234567', T0), null);
  assert.equal(verifyTotpCode(secret, 'abcdef', T0), null);
  assert.equal(verifyTotpCode(secret, '', T0), null);
  assert.equal(verifyTotpCode('NOT BASE32 !!', '123456', T0), null);

  // Replay: the code for a spent step is dead even inside its window.
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0), T0, S0), null, 'the spent code is refused');
  assert.equal(verifyTotpCode(secret, codeAt(secret, S0 + 1), T0, S0), S0 + 1, 'the next code still works');
});

// ---------- migration 12 ----------

test('migration 12 adds the MFA columns and the challenge table, and the ledger records it', async () => {
  const db = openDatabase(':memory:');
  const status = await migrationStatus(db);
  const applied12 = status.applied.find((m) => m.version === 12);
  assert.ok(applied12, 'migration 12 is applied');
  assert.equal(applied12.name, 'mfa-totp');
  // The ledger stays ordered and complete (13 = rbac-teams lands after this).
  assert.equal(status.latest, MIGRATIONS[MIGRATIONS.length - 1].version);
  assert.equal(status.upToDate, true);

  const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(userCols.includes('mfa_secret'), 'users.mfa_secret exists');
  assert.ok(userCols.includes('mfa_last_timestep'), 'users.mfa_last_timestep exists');
  const challenge = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mfa_challenges'").get();
  assert.ok(challenge, 'the mfa_challenges table exists');
});

// ---------- enrollment and the login guard ----------

test('enabling MFA needs a live code, audits the change, and makes direct login refuse', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'mfa-enable@test.com', 'password-123', 'مستخدم التفعيل');
  assert.equal(await getMfaEnabled(db, user.id), false, 'a fresh account has no MFA');

  const enrollment = newMfaEnrollment('mfa-enable@test.com');
  assert.match(enrollment.secret, /^[A-Z2-7]{32}$/);
  assert.ok(enrollment.otpauthUrl.includes(enrollment.secret));

  // A dead code (two steps back) refuses; the account stays without MFA.
  await assert.rejects(
    enableUserMfa(db, user.id, enrollment.secret, codeAt(enrollment.secret, S0 - 2), T0),
    isHttpError(400)
  );
  assert.equal(await getMfaEnabled(db, user.id), false);

  // A garbage secret refuses too — nothing is stored on a bad enrollment.
  await assert.rejects(
    enableUserMfa(db, user.id, '!!!not-base32!!!', '123456', T0),
    isHttpError(400)
  );
  assert.equal(await getMfaEnabled(db, user.id), false);

  await enableUserMfa(db, user.id, enrollment.secret, codeAt(enrollment.secret, S0), T0);
  assert.equal(await getMfaEnabled(db, user.id), true);

  const audit = db.prepare("SELECT user_id FROM audit_log WHERE action = 'user.mfa_enabled'").get() as { user_id: number };
  assert.equal(audit.user_id, user.id);

  // loginUser can never bypass the second factor: it refuses loudly.
  await assert.rejects(loginUser(db, 'mfa-enable@test.com', 'password-123'), isHttpError(409));

  // The secret is never exposed through the ordinary user views.
  const fresh = await getUserById(db, user.id);
  assert.equal('mfa_secret' in fresh, false, 'the session view carries no MFA secret');
});

// ---------- the two-step login ----------

test('the challenge login: wrong code burns an attempt, the right code opens a session, the challenge is single-use', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'mfa-login@test.com', 'password-123', 'مستخدم الدخول');
  const { secret } = newMfaEnrollment('mfa-login@test.com');
  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0); // spends S0

  // Step 1: password proven → a challenge, never a session.
  const mfaToken = await startMfaLogin(db, user.id, T0 + 60_000);
  assert.match(mfaToken, /^[0-9a-f]{64}$/);
  assert.equal(await authenticate(db, mfaToken), undefined, 'the challenge token is not a session');

  // A dead code burns one attempt and answers 400 — the challenge survives.
  await assert.rejects(
    completeMfaLogin(db, mfaToken, codeAt(secret, S0 - 5), T0 + 61_000),
    isHttpError(400, /Invalid code/)
  );

  // Step 2: the next live code opens a real session, audited.
  const login = await completeMfaLogin(db, mfaToken, codeAt(secret, S0 + 3), T0 + 61_000);
  const session = await authenticate(db, login.token);
  assert.ok(session);
  assert.equal(session.id, user.id);
  const audit = db.prepare("SELECT user_id FROM audit_log WHERE action = 'user.mfa_login'").get() as { user_id: number };
  assert.equal(audit.user_id, user.id);

  // The challenge is single-use: spent and gone.
  await assert.rejects(
    completeMfaLogin(db, mfaToken, codeAt(secret, S0 + 9), T0 + 62_000),
    isHttpError(401, /Invalid MFA challenge/)
  );

  // A spent code never works again inside its window, on any challenge.
  const again = await startMfaLogin(db, user.id, T0 + 65_000);
  await assert.rejects(
    completeMfaLogin(db, again, codeAt(secret, S0 + 3), T0 + 66_000),
    isHttpError(400, /Invalid code/),
    'the code spent at the previous login is refused (replay protection)'
  );
});

test('an expired challenge is refused and deleted', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'mfa-expired@test.com', 'password-123', 'مستخدم الصلاحية');
  const { secret } = newMfaEnrollment('mfa-expired@test.com');
  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0);

  const mfaToken = await startMfaLogin(db, user.id, T0);
  const late = T0 + MFA_CHALLENGE_TTL_MS + 1_000;
  await assert.rejects(
    completeMfaLogin(db, mfaToken, codeAt(secret, Math.floor(late / stepMs) + 1), late),
    isHttpError(401, /expired/)
  );
  await assert.rejects(
    completeMfaLogin(db, mfaToken, codeAt(secret, Math.floor((late + 1_000) / stepMs) + 1), late + 1_000),
    isHttpError(401, /Invalid MFA challenge/),
    'the expired challenge row is gone'
  );
});

test('the challenge dies after five invalid codes', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'mfa-attempts@test.com', 'password-123', 'مستخدم المحاولات');
  const { secret } = newMfaEnrollment('mfa-attempts@test.com');
  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0);

  const mfaToken = await startMfaLogin(db, user.id, T0 + 60_000);
  const dead = codeAt(secret, S0 - 5);
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(completeMfaLogin(db, mfaToken, dead, T0 + 61_000 + i), isHttpError(400, /Invalid code/));
  }
  // The fifth failure kills the challenge outright — brute force stops here.
  await assert.rejects(completeMfaLogin(db, mfaToken, dead, T0 + 66_000), isHttpError(401, /Too many invalid codes/));
  const live = codeAt(secret, Math.floor((T0 + 67_000) / stepMs) + 1);
  await assert.rejects(completeMfaLogin(db, mfaToken, live, T0 + 67_000), isHttpError(401, /Invalid MFA challenge/));
});

// ---------- disabling ----------

test('disabling needs the password AND a live code, and only then clears the factor', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'mfa-disable@test.com', 'password-123', 'مستخدم الإيقاف');
  const { secret } = newMfaEnrollment('mfa-disable@test.com');
  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0);

  await assert.rejects(
    disableUserMfa(db, user.id, 'wrong-password', codeAt(secret, S0 + 9), T0 + 60_000),
    isHttpError(401, /Invalid password/)
  );
  assert.equal(await getMfaEnabled(db, user.id), true, 'a wrong password disables nothing');
  await assert.rejects(
    disableUserMfa(db, user.id, 'password-123', codeAt(secret, S0 - 9), T0 + 61_000),
    isHttpError(400, /Invalid code/)
  );
  assert.equal(await getMfaEnabled(db, user.id), true, 'a wrong code disables nothing');

  await disableUserMfa(db, user.id, 'password-123', codeAt(secret, S0 + 3), T0 + 62_000);
  assert.equal(await getMfaEnabled(db, user.id), false);
  const audit = db.prepare("SELECT user_id FROM audit_log WHERE action = 'user.mfa_disabled'").get() as { user_id: number };
  assert.equal(audit.user_id, user.id);

  // Without the factor, the classic login works again.
  const login = await loginUser(db, 'mfa-disable@test.com', 'password-123');
  assert.ok(login.token);

  // Disabling an account without MFA answers a clear 400.
  await assert.rejects(disableUserMfa(db, user.id, 'password-123', '123456', T0), isHttpError(400, /not enabled/));
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-mfa-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('MFA over HTTP: enroll, disable with password+code, re-enroll, and log in in two steps', async () => {
  // Isolate from the per-IP auth budget (its own HTTP behaviour is covered by
  // ratelimit.test.ts): this test makes many anonymous auth-surface calls.
  process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN = '0';
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stamp = Date.now();
  const json = { 'Content-Type': 'application/json' };
  const authJson = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const nowCode = (secret: string, offset = 0): string => totpCodeAt(secret, Math.floor(Date.now() / 30_000) + offset);

  // Register + classic login: unchanged shape, no MFA yet.
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ email: `mfa-http-${stamp}@nova.test`, password: 'password-123', name: 'مستخدم MFA' }),
  });
  assert.equal(reg.status, 200);
  const first = (await reg.json()) as { token: string };
  const classic = await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ email: `mfa-http-${stamp}@nova.test`, password: 'password-123' }),
  })).json() as { token?: string; mfaRequired?: boolean };
  assert.ok(classic.token && classic.mfaRequired === undefined, 'without MFA the login is one step');

  // Status and enrollment.
  const off = await (await fetch(`${base}/api/auth/mfa/status`, { headers: authJson(first.token) })).json() as { enabled: boolean };
  assert.equal(off.enabled, false);
  const enroll = await (await fetch(`${base}/api/auth/mfa/setup`, { method: 'POST', headers: authJson(first.token) })).json() as { secret: string; otpauthUrl: string };
  assert.match(enroll.secret, /^[A-Z2-7]{32}$/);
  assert.ok(enroll.otpauthUrl.includes(enroll.secret));
  const enable = await fetch(`${base}/api/auth/mfa/enable`, {
    method: 'POST', headers: authJson(first.token),
    body: JSON.stringify({ secret: enroll.secret, code: nowCode(enroll.secret) }),
  });
  assert.equal(enable.status, 200);
  const on = await (await fetch(`${base}/api/auth/mfa/status`, { headers: authJson(first.token) })).json() as { enabled: boolean };
  assert.equal(on.enabled, true);

  // The login is now two steps: a challenge, and the challenge is NOT a session.
  const step1 = await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ email: `mfa-http-${stamp}@nova.test`, password: 'password-123' }),
  })).json() as { mfaRequired: boolean; mfaToken: string; token?: string };
  assert.equal(step1.mfaRequired, true);
  assert.ok(!step1.token, 'step one never issues a session token');
  const asBearer = await fetch(`${base}/api/me`, { headers: authJson(step1.mfaToken) });
  assert.equal(asBearer.status, 401, 'the challenge token does not authenticate');

  // Disabling over HTTP needs the password and the NEXT code (the enrollment
  // code's step is spent by design — replay protection).
  const disable = await fetch(`${base}/api/auth/mfa/disable`, {
    method: 'POST', headers: authJson(first.token),
    body: JSON.stringify({ password: 'password-123', code: nowCode(enroll.secret, 1) }),
  });
  assert.equal(disable.status, 200, 'password + next live code disables the factor');
  const afterOff = await (await fetch(`${base}/api/auth/mfa/status`, { headers: authJson(first.token) })).json() as { enabled: boolean };
  assert.equal(afterOff.enabled, false);

  // Re-enroll with a fresh secret and walk the two-step login to a session.
  const enroll2 = await (await fetch(`${base}/api/auth/mfa/setup`, { method: 'POST', headers: authJson(first.token) })).json() as { secret: string };
  const enable2 = await fetch(`${base}/api/auth/mfa/enable`, {
    method: 'POST', headers: authJson(first.token),
    body: JSON.stringify({ secret: enroll2.secret, code: nowCode(enroll2.secret) }),
  });
  assert.equal(enable2.status, 200);
  const step1b = await (await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ email: `mfa-http-${stamp}@nova.test`, password: 'password-123' }),
  })).json() as { mfaToken: string };
  const dead = nowCode(enroll2.secret, -9);
  const badTry = await fetch(`${base}/api/auth/mfa/verify`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ mfaToken: step1b.mfaToken, code: dead }),
  });
  assert.equal(badTry.status, 400, 'an out-of-window code answers 400');
  const badBody = (await badTry.json()) as { error: string };
  assert.match(badBody.error, /Invalid code/);
  const step2 = await fetch(`${base}/api/auth/mfa/verify`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ mfaToken: step1b.mfaToken, code: nowCode(enroll2.secret, 1) }),
  });
  assert.equal(step2.status, 200, 'the next live code completes the login');
  const second = (await step2.json()) as { token: string };
  const me = await fetch(`${base}/api/me`, { headers: authJson(second.token) });
  assert.equal(me.status, 200);
  const final = await (await fetch(`${base}/api/auth/mfa/status`, { headers: authJson(second.token) })).json() as { enabled: boolean };
  assert.equal(final.enabled, true);

  // Unknown challenges answer 401, never a session.
  const ghost = await fetch(`${base}/api/auth/mfa/verify`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ mfaToken: 'f'.repeat(64), code: nowCode(enroll2.secret, 5) }),
  });
  assert.equal(ghost.status, 401);

  delete process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN;
  // Close here, not only in the after() hook: the runner can fire root hooks
  // before this test binds its socket, and a listening server keeps the
  // process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
