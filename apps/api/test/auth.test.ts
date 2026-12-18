import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerUser, loginUser, authenticate, verifyPassword, hashPassword } from '../src/auth.js';
import { openDatabase } from '../src/db.js';
import { HttpError } from '../src/router.js';

test('password hashing is salted and verifiable', () => {
  const h1 = hashPassword('secret-pass-1');
  const h2 = hashPassword('secret-pass-1');
  assert.notEqual(h1, h2, 'same password must produce different salted hashes');
  assert.equal(verifyPassword('secret-pass-1', h1), true);
  assert.equal(verifyPassword('wrong-pass', h1), false);
});

test('register + login + authenticate round-trip', async () => {
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'User@Test.COM', 'strong-password', 'Test User');
  assert.equal(user.email, 'user@test.com');
  // Phase 7, tranche 1: the FIRST user on an empty database bootstraps as
  // the platform's administrator (ADR-021) — no longer a plain 'user'.
  assert.equal(user.role, 'admin');

  await assert.rejects(registerUser(db, 'user@test.com', 'another-password', 'Dup'), (e) => e instanceof HttpError && e.status === 409);
  await assert.rejects(registerUser(db, 'bad-email', 'strong-password', 'X'), (e) => e instanceof HttpError && e.status === 400);
  await assert.rejects(registerUser(db, 'ok@email.com', 'short', 'X'), (e) => e instanceof HttpError && e.status === 400);

  const login = await loginUser(db, 'user@test.com', 'strong-password');
  assert.ok(login.token.length >= 64);
  await assert.rejects(loginUser(db, 'user@test.com', 'wrong-password'), (e) => e instanceof HttpError && e.status === 401);

  const session = await authenticate(db, login.token);
  assert.ok(session);
  assert.equal(session.id, user.id);

  assert.equal(await authenticate(db, 'nonexistent-token'), undefined);

  const past = new Date(Date.now() - 1000).toISOString();
  db.prepare('UPDATE sessions SET expires_at = ?').run(past);
  assert.equal(await authenticate(db, login.token), undefined, 'expired session must not authenticate');
});
