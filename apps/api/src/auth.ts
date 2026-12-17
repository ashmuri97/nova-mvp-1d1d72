import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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

export function registerUser(db: DatabaseSync, email: string, password: string, name: string): SessionUser {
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
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(normalized);
  if (exists) {
    throw new HttpError(409, 'Email already registered');
  }
  const result = db
    .prepare('INSERT INTO users (email, password_hash, name) VALUES (?, ?, ?)')
    .run(normalized, hashPassword(password), name.trim());
  return getUserById(db, Number(result.lastInsertRowid));
}

export function loginUser(db: DatabaseSync, email: string, password: string): { token: string; user: SessionUser } {
  const normalized = email.trim().toLowerCase();
  const row = db
    .prepare('SELECT id, password_hash FROM users WHERE email = ?')
    .get(normalized) as { id: number; password_hash: string } | undefined;
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new HttpError(401, 'Invalid email or password');
  }
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, row.id, expiresAt);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
  return { token, user: getUserById(db, row.id) };
}

export function authenticate(db: DatabaseSync, token: string | undefined): SessionUser | undefined {
  if (!token) return undefined;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.role, u.credits, u.locale
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, new Date().toISOString()) as SessionUser | undefined;
  return row ?? undefined;
}

export function logout(db: DatabaseSync, token: string | undefined): void {
  if (token) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  }
}

export function requireAuth(ctx: { userId?: number }): number {
  if (!ctx.userId) throw new HttpError(401, 'Authentication required');
  return ctx.userId;
}

export function getUserById(db: DatabaseSync, id: number): SessionUser {
  const row = db
    .prepare('SELECT id, email, name, role, credits, locale FROM users WHERE id = ?')
    .get(id) as SessionUser | undefined;
  if (!row) throw new HttpError(404, 'User not found');
  return row;
}
