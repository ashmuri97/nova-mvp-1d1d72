import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DataStore } from './store/types.js';
import { HttpError } from './router.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  const normalized = email.trim().toLowerCase();
  const row = await db
    .get<{ id: number; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = ?', [normalized]);
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new HttpError(401, 'Invalid email or password');
  }
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', [token, row.id, expiresAt]);
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [new Date().toISOString()]);
  return { token, user: await getUserById(db, row.id) };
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
