import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DataStore } from './store/types.js';
import { HttpError } from './router.js';
import { generateMfaSecret, mfaOtpauthUrl, verifyTotpCode } from './mfa.js';
import { encryptSecret, decryptSecret, cannotDecryptMessage } from './crypto.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** An MFA challenge outlives its window in five minutes, then it is dead. */
export const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Failed code attempts before the challenge is refused outright (brute-force cap). */
export const MFA_MAX_ATTEMPTS = 5;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export interface SessionUser {
  id: number;
  email: string;
  name: string;
  role: string;
  credits: number;
  locale: string;
}

export async function registerUser(db: DataStore, email: string, password: string, name: string): Promise<SessionUser> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new HttpError(400, 'Invalid email address');
  }
  if (password.length < 8) {
    throw new HttpError(400, 'Password must be at least 8 characters');
  }
  if (!name.trim()) {
    throw new HttpError(400, 'Name is required');
  }
  const exists = await db.get('SELECT id FROM users WHERE email = ?', [normalized]);
  if (exists) {
    throw new HttpError(409, 'Email already registered');
  }
  // Admin bootstrap (Phase 7, tranche 1 — ADR-021): the FIRST user registered
  // on an empty database becomes the platform's administrator. On a database
  // that already has users nobody is promoted automatically (promoting an
  // existing user is RBAC work, not this rule).
  const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users');
  const role = Number(count?.n ?? 0) === 0 ? 'admin' : 'user';
  const result = await db
    .insert('INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)', [normalized, hashPassword(password), name.trim(), role]);
  if (role === 'admin') {
    await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
      result.id, 'user.became_admin',
      `user ${result.id} ("${normalized}") bootstrapped as the first administrator`,
    ]);
  }
  return getUserById(db, result.id);
}

export async function loginUser(db: DataStore, email: string, password: string): Promise<{ token: string; user: SessionUser }> {
  const creds = await verifyLoginCredentials(db, email, password);
  // This helper can never bypass MFA: for an enabled account it refuses
  // loudly instead of issuing a session. The login route builds the MFA
  // challenge flow itself (see routes.ts).
  if (creds.mfaSecret !== null) {
    throw new HttpError(409, 'MFA required for this account — use the mfa login flow');
  }
  return { token: await createSession(db, creds.id), user: await getUserById(db, creds.id) };
}

/** Credentials check only: 401 on a bad pair, never revealing which half failed. */
export async function verifyLoginCredentials(
  db: DataStore,
  email: string,
  password: string
): Promise<{ id: number; mfaSecret: string | null }> {
  const normalized = email.trim().toLowerCase();
  const row = await db
    .get<{ id: number; password_hash: string; mfa_secret: string | null }>(
      'SELECT id, password_hash, mfa_secret FROM users WHERE email = ?',
      [normalized]
    );
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new HttpError(401, 'Invalid email or password');
  }
  return { id: row.id, mfaSecret: row.mfa_secret };
}

/** Issue a session row for a user whose credentials are already proven. */
export async function createSession(db: DataStore, userId: number): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', [token, userId, expiresAt]);
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [new Date().toISOString()]);
  return token;
}

export async function authenticate(db: DataStore, token: string | undefined): Promise<SessionUser | undefined> {
  if (!token) return undefined;
  const row = await db.get<SessionUser>(
    `SELECT u.id, u.email, u.name, u.role, u.credits, u.locale
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > ?`,
    [token, new Date().toISOString()]
  );
  return row ?? undefined;
}

export async function logout(db: DataStore, token: string | undefined): Promise<void> {
  if (token) {
    await db.run('DELETE FROM sessions WHERE token = ?', [token]);
  }
}

export function requireAuth(ctx: { userId?: number }): number {
  if (!ctx.userId) throw new HttpError(401, 'Authentication required');
  return ctx.userId;
}

export async function getUserById(db: DataStore, id: number): Promise<SessionUser> {
  const row = await db.get<SessionUser>('SELECT id, email, name, role, credits, locale FROM users WHERE id = ?', [id]);
  if (!row) throw new HttpError(404, 'User not found');
  return row;
}

// ---------- MFA (Phase 7, tranche 3 — TOTP; see src/mfa.ts) ----------

/** Whether the account has an enrolled TOTP secret. Never exposes the secret. */
export async function getMfaEnabled(db: DataStore, userId: number): Promise<boolean> {
  const row = await db.get<{ enabled: number }>('SELECT (mfa_secret IS NOT NULL) AS enabled FROM users WHERE id = ?', [userId]);
  if (!row) throw new HttpError(404, 'User not found');
  return Number(row.enabled) === 1;
}

/** Enrollment step 1: a fresh secret, returned to the caller and NOT stored. */
export function newMfaEnrollment(email: string): { secret: string; otpauthUrl: string } {
  const secret = generateMfaSecret();
  return { secret, otpauthUrl: mfaOtpauthUrl(secret, email) };
}

/**
 * Enrollment step 2: verify a live code for THIS secret, then store it.
 * The accepted timestep is recorded so the enrollment code itself cannot
 * be replayed later at login.
 */
export async function enableUserMfa(db: DataStore, userId: number, secret: string, code: string, now: number = Date.now()): Promise<void> {
  const trimmed = (secret ?? '').trim().toUpperCase();
  const timestep = verifyTotpCode(trimmed, code ?? '', now);
  if (timestep === null) {
    throw new HttpError(400, 'Invalid secret or code');
  }
  // Encryption at rest (Phase 8, tranche 1): the stored secret is encrypted
  // when NOVA_ENCRYPTION_KEY is set; without the key it stays as-is (the
  // documented pre-tranche behavior).
  await db.run('UPDATE users SET mfa_secret = ?, mfa_last_timestep = ? WHERE id = ?', [encryptSecret(trimmed), timestep, userId]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'user.mfa_enabled',
    `TOTP enabled for user ${userId}`,
  ]);
}

/**
 * Disabling requires BOTH the password and a live TOTP code: a hijacked
 * session alone cannot silently remove the second factor.
 */
export async function disableUserMfa(db: DataStore, userId: number, password: string, code: string, now: number = Date.now()): Promise<void> {
  const row = await db.get<{ password_hash: string; mfa_secret: string | null; mfa_last_timestep: number | null }>(
    'SELECT password_hash, mfa_secret, mfa_last_timestep FROM users WHERE id = ?',
    [userId]
  );
  if (!row) throw new HttpError(404, 'User not found');
  if (row.mfa_secret === null) throw new HttpError(400, 'MFA is not enabled');
  if (!verifyPassword(password ?? '', row.password_hash)) {
    throw new HttpError(401, 'Invalid password');
  }
  const storedSecret = decryptSecret(row.mfa_secret);
  if (storedSecret === null) throw new HttpError(409, cannotDecryptMessage('the MFA secret'));
  const timestep = verifyTotpCode(storedSecret, code ?? '', now, row.mfa_last_timestep ?? undefined);
  if (timestep === null) {
    throw new HttpError(400, 'Invalid code');
  }
  await db.run('UPDATE users SET mfa_secret = NULL, mfa_last_timestep = NULL WHERE id = ?', [userId]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'user.mfa_disabled',
    `TOTP disabled for user ${userId} (password re-verified)`,
  ]);
}

/** Login step 1 for an MFA account: a short-lived, attempt-capped challenge. */
export async function startMfaLogin(db: DataStore, userId: number, now: number = Date.now()): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(now + MFA_CHALLENGE_TTL_MS).toISOString();
  await db.run('INSERT INTO mfa_challenges (token, user_id, expires_at) VALUES (?, ?, ?)', [token, userId, expiresAt]);
  // The sweep uses the SAME clock as the expiry — never a mix of injected and
  // real time (a row must not be born already expired by clock mismatch).
  await db.run('DELETE FROM mfa_challenges WHERE expires_at < ?', [new Date(now).toISOString()]);
  return token;
}

/**
 * Login step 2: exchange the challenge token plus a live TOTP code for a
 * real session. The challenge is single-use; a wrong code burns one of its
 * attempts and it dies after MFA_MAX_ATTEMPTS. The accepted timestep is
 * recorded on the user, so the code cannot be spent twice.
 */
export async function completeMfaLogin(
  db: DataStore,
  mfaToken: string,
  code: string,
  now: number = Date.now()
): Promise<{ token: string; user: SessionUser }> {
  const row = await db.get<{
    id: number; attempts: number; expires_at: string;
    mfa_secret: string; mfa_last_timestep: number | null;
  }>(
    `SELECT c.user_id AS id, c.attempts, c.expires_at, u.mfa_secret, u.mfa_last_timestep
     FROM mfa_challenges c JOIN users u ON u.id = c.user_id
     WHERE c.token = ?`,
    [mfaToken]
  );
  if (!row) throw new HttpError(401, 'Invalid MFA challenge');
  if (new Date(row.expires_at).getTime() <= now) {
    await db.run('DELETE FROM mfa_challenges WHERE token = ?', [mfaToken]);
    throw new HttpError(401, 'MFA challenge expired — log in again');
  }
  const storedSecret = decryptSecret(row.mfa_secret);
  if (storedSecret === null) throw new HttpError(409, cannotDecryptMessage('the MFA secret'));
  const timestep = verifyTotpCode(storedSecret, code ?? '', now, row.mfa_last_timestep ?? undefined);
  if (timestep === null) {
    const attempts = row.attempts + 1;
    if (attempts >= MFA_MAX_ATTEMPTS) {
      await db.run('DELETE FROM mfa_challenges WHERE token = ?', [mfaToken]);
      throw new HttpError(401, 'Too many invalid codes — log in again');
    }
    await db.run('UPDATE mfa_challenges SET attempts = ? WHERE token = ?', [attempts, mfaToken]);
    throw new HttpError(400, 'Invalid code');
  }
  await db.run('DELETE FROM mfa_challenges WHERE token = ?', [mfaToken]);
  await db.run('UPDATE users SET mfa_last_timestep = ? WHERE id = ?', [timestep, row.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    row.id, 'user.mfa_login',
    `login completed with a TOTP code (time step ${timestep})`,
  ]);
  return { token: await createSession(db, row.id), user: await getUserById(db, row.id) };
}
