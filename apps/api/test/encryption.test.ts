import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import type { DataStore } from '../src/store/types.js';
import { registerUser, enableUserMfa, disableUserMfa, startMfaLogin, completeMfaLogin } from '../src/auth.js';
import { generateMfaSecret, totpCodeAt } from '../src/mfa.js';
import { startIntegrationFlow, completeIntegrationFlow, listIntegrations } from '../src/integrations/hub.js';
import { createBackup, restoreBackup, getBackupFile } from '../src/backups.js';
import { encryptSecret, decryptSecret, encryptionEnabled } from '../src/crypto.js';
import { HttpError } from '../src/router.js';

/**
 * Quality & Security, tranche 1: encryption at rest (Phase 8).
 *
 * Coverage: the AES-256-GCM envelope itself (identity without a key, fresh
 * IV per encryption, hex and passphrase keys, tamper/wrong-key/missing-key
 * all failing CLOSED with null), the three wired surfaces (the MFA secret
 * encrypted on disk with login/disabling decrypting transparently, OAuth
 * tokens encrypted at the connect write, backup dump files encrypted on
 * disk with restore decrypting transparently), and the honesty paths: a
 * lost key answers a NAMED error (409) instead of a wrong-code error or a
 * mangled restore, and legacy plaintext values pass through untouched.
 *
 * Honest scope (stated, not hidden): application-layer protection of the
 * listed fields only — no full-database encryption, no key rotation API,
 * no KMS; without NOVA_ENCRYPTION_KEY nothing changes at all.
 */

const isHttpError = (status: number, match?: RegExp) => (err: unknown): boolean =>
  err instanceof HttpError && err.status === status && (!match || match.test(err.message));

const HEX_KEY_A = 'a'.repeat(64);
const HEX_KEY_B = 'b'.repeat(64);
const PASSPHRASE = 'nova-passphrase-السر-الأول';

const T0 = 1_700_000_000_000;
const S0 = Math.floor(T0 / 30_000);
const stepMs = 30_000;
const codeAt = (secret: string, step: number): string => totpCodeAt(secret, step);

// Isolated backup dir (createBackup reads NOVA_BACKUP_DIR; the typed const
// keeps strict typecheck honest below).
const ENC_BACKUP_DIR = join(mkdtempSync(join(tmpdir(), 'nova-enc-')), 'backups');
process.env.NOVA_BACKUP_DIR = ENC_BACKUP_DIR;

/** Always end with the key deleted: other tests in this process (and the
 *  honest default deployment) run with encryption OFF. */
after(() => { delete process.env.NOVA_ENCRYPTION_KEY; });

// ---------- the envelope ----------

test('without a key encryption is OFF: encrypt is the identity and plaintext passes through', () => {
  delete process.env.NOVA_ENCRYPTION_KEY;
  assert.equal(encryptionEnabled(), false);
  assert.equal(encryptSecret('sensitive-value'), 'sensitive-value');
  assert.equal(decryptSecret('plain-legacy-value'), 'plain-legacy-value');
});

test('a hex key encrypts with the enc:v1 envelope and a fresh IV, and round-trips', () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  assert.equal(encryptionEnabled(), true);
  const enc = encryptSecret('sensitive-value');
  assert.ok(enc.startsWith('enc:v1:'), 'self-describing envelope');
  assert.ok(!enc.includes('sensitive-value'), 'the plaintext never rides along');
  assert.equal(decryptSecret(enc), 'sensitive-value');
  const enc2 = encryptSecret('sensitive-value');
  assert.notEqual(enc, enc2, 'a fresh IV every time');
  assert.equal(decryptSecret(enc2), 'sensitive-value');
  delete process.env.NOVA_ENCRYPTION_KEY;
});

test('a passphrase key is scrypt-stretched (fixed versioned salt) and round-trips', () => {
  process.env.NOVA_ENCRYPTION_KEY = PASSPHRASE;
  assert.equal(encryptionEnabled(), true, 'a non-hex string is a passphrase, not an error');
  const enc = encryptSecret('قيمة سرية بالعربية');
  assert.ok(enc.startsWith('enc:v1:'));
  assert.equal(decryptSecret(enc), 'قيمة سرية بالعربية');
  // The same passphrase derives the same key: the envelope still opens.
  process.env.NOVA_ENCRYPTION_KEY = PASSPHRASE;
  assert.equal(decryptSecret(enc), 'قيمة سرية بالعربية');
  delete process.env.NOVA_ENCRYPTION_KEY;
});

test('tampering, a wrong key and a missing key all fail CLOSED: null, never a wrong value', () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const enc = encryptSecret('the-real-secret');
  // Tamper with the ciphertext: the GCM tag must refuse it.
  const parts = enc.split(':');
  const flipped = parts[3].slice(0, -1) + (parts[3].endsWith('Z') ? 'A' : 'Z');
  assert.equal(decryptSecret([parts[0], parts[1], parts[2], flipped].join(':')), null, 'tampered ciphertext');
  assert.equal(decryptSecret('enc:v1:not:a:shape'), null, 'a malformed envelope');
  // Wrong key: same honest null — indistinguishable from tampering, by design.
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_B;
  assert.equal(decryptSecret(enc), null, 'wrong key');
  // Missing key with encrypted data: null again; the caller names the cause.
  delete process.env.NOVA_ENCRYPTION_KEY;
  assert.equal(decryptSecret(enc), null, 'missing key');
  // A legacy plaintext value passes through EVEN with a key configured.
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  assert.equal(decryptSecret('plain-legacy-value'), 'plain-legacy-value', 'plaintext passthrough');
  delete process.env.NOVA_ENCRYPTION_KEY;
});

// ---------- MFA secret ----------

test('the MFA secret is encrypted on disk; login and disabling decrypt it transparently', async () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'enc-mfa@test.com', 'password-123', 'مستخدم التشفير');
  const secret = generateMfaSecret();

  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0);
  const row = await db.get<{ mfa_secret: string | null }>('SELECT mfa_secret FROM users WHERE id = ?', [user.id]);
  assert.ok(row?.mfa_secret?.startsWith('enc:v1:'), 'the stored secret is the encrypted envelope');
  assert.ok(!row?.mfa_secret?.includes(secret), 'the raw secret never touches the database');

  // The full challenge login decrypts transparently: one step ahead (the
  // enrollment timestep was recorded, replaying it must not work anyway).
  const mfaToken = await startMfaLogin(db, user.id, T0 + stepMs);
  const session = await completeMfaLogin(db, mfaToken, codeAt(secret, S0 + 1), T0 + stepMs);
  assert.ok(session.token.length > 0, 'the encrypted secret still verifies a live code');

  // Disabling decrypts transparently too, then clears the column.
  await disableUserMfa(db, user.id, 'password-123', codeAt(secret, S0 + 2), T0 + 2 * stepMs);
  const cleared = await db.get<{ mfa_secret: string | null }>('SELECT mfa_secret FROM users WHERE id = ?', [user.id]);
  assert.equal(cleared?.mfa_secret, null);
  delete process.env.NOVA_ENCRYPTION_KEY;
});

test('MFA honesty: losing the key answers a NAMED 409, never a wrong-code 400', async () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'enc-mfa-lost@test.com', 'password-123', 'مستخدم فقدان المفتاح');
  const secret = generateMfaSecret();
  await enableUserMfa(db, user.id, secret, codeAt(secret, S0), T0);
  delete process.env.NOVA_ENCRYPTION_KEY;

  const mfaToken = await startMfaLogin(db, user.id, T0 + stepMs);
  await assert.rejects(
    () => completeMfaLogin(db, mfaToken, codeAt(secret, S0 + 1), T0 + stepMs),
    isHttpError(409, /NOVA_ENCRYPTION_KEY/)
  );
  await assert.rejects(
    () => disableUserMfa(db, user.id, 'password-123', codeAt(secret, S0 + 2), T0 + 2 * stepMs),
    isHttpError(409, /NOVA_ENCRYPTION_KEY/)
  );
});

// ---------- OAuth tokens ----------

test('OAuth tokens are encrypted at the connect write and never appear in listings', async () => {
  process.env.NOVA_INTEGRATION_GITHUB_CLIENT_ID = 'enc-test-client-id';
  process.env.NOVA_INTEGRATION_GITHUB_CLIENT_SECRET = 'enc-test-client-secret';
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'enc-hub@test.com', 'password-123', 'مستخدم الربط');

  const start = await startIntegrationFlow(db, user.id, 'github', 'http://127.0.0.1:8787/api/integrations/callback');
  const connected = await completeIntegrationFlow(db, 'the-code', start.state, async () => ({
    accessToken: 'gho_plain-access-token',
    refreshToken: 'gho_plain-refresh-token',
  }));
  assert.equal(connected.status, 'connected');

  const raw = await db.get<{ access_token: string | null; refresh_token: string | null }>(
    'SELECT access_token, refresh_token FROM integrations WHERE id = ?', [start.integrationId]
  );
  assert.ok(raw?.access_token?.startsWith('enc:v1:'), 'the access token is encrypted at rest');
  assert.ok(!raw?.access_token?.includes('gho_plain-access-token'));
  assert.ok(raw?.refresh_token?.startsWith('enc:v1:'), 'the refresh token too');
  // The listing strips tokens entirely — with or without encryption.
  const listed = (await listIntegrations(db, user.id)).find((r) => r.id === start.integrationId);
  assert.ok(listed, 'the connection is listed');
  assert.equal('access_token' in listed, false);

  delete process.env.NOVA_INTEGRATION_GITHUB_CLIENT_ID;
  delete process.env.NOVA_INTEGRATION_GITHUB_CLIENT_SECRET;
  delete process.env.NOVA_ENCRYPTION_KEY;
});

// ---------- backup dump files ----------

test('a backup dump file is encrypted on disk; restore decrypts transparently and the download is the raw file', async () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const db = openDatabase(':memory:');
  await registerUser(db, 'enc-backup@test.com', 'password-123', 'مستخدم النسخ');

  const meta = await createBackup(db, 'manual', null);
  const file = join(ENC_BACKUP_DIR, meta.fileName);
  assert.ok(existsSync(file), 'the dump file exists');
  const onDisk = readFileSync(file, 'utf8');
  assert.ok(onDisk.startsWith('enc:v1:'), 'the file on disk is the encrypted envelope');
  assert.ok(!onDisk.includes('"users"'), 'no plaintext table data rides along');
  assert.equal(meta.bytes, Buffer.byteLength(onDisk, 'utf8'), 'the bytes metadata is the STORED size');

  // The download serves the file as stored (encrypted); another instance
  // with the same key can restore from exactly these bytes.
  const dl = await getBackupFile(db, meta.id);
  assert.ok(dl.json.startsWith('enc:v1:'), 'the download is the raw stored file');

  const restored = await restoreBackup(db, 1, meta.id);
  assert.ok(restored.rows >= 1, 'restore decrypts transparently and rebuilds the tables');
  delete process.env.NOVA_ENCRYPTION_KEY;
});

test('backup honesty: an encrypted dump without its key answers a named 409 and nothing executes', async () => {
  process.env.NOVA_ENCRYPTION_KEY = HEX_KEY_A;
  const db = openDatabase(':memory:');
  const user = await registerUser(db, 'enc-backup-lost@test.com', 'password-123', 'مستخدم فقدان المفتاح');
  const meta = await createBackup(db, 'manual', null);
  // Post-backup row: must still exist after the refused restore.
  await registerUser(db, 'enc-after-backup@test.com', 'password-123', 'مستخدم بعد النسخ');

  delete process.env.NOVA_ENCRYPTION_KEY;
  await assert.rejects(() => restoreBackup(db, user.id, meta.id), isHttpError(409, /NOVA_ENCRYPTION_KEY/));
  const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users');
  assert.equal(count?.n, 2, 'the refused restore executed nothing');
});
