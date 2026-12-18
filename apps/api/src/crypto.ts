import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/**
 * Encryption at rest (Phase 8, tranche 1) — opt-in, application-layer
 * AES-256-GCM for the few fields that are secrets by nature: MFA/TOTP
 * secrets (users.mfa_secret), OAuth tokens (integrations.access_token /
 * refresh_token) and backup dump files. Zero dependencies: node:crypto only.
 *
 * Opt-in and honest: without NOVA_ENCRYPTION_KEY nothing changes — secrets
 * are stored as-is exactly as before (the long-standing documented gap).
 * With the key set, every NEW write is encrypted; existing plaintext rows
 * keep working (decryption passes plaintext through), and are NOT rewritten
 * until their natural next write — no migration, by design.
 *
 * The format is self-describing so plaintext and encrypted values can share
 * one column: 'enc:v1:<iv-b64>:<tag-b64>:<ciphertext-b64>'. The v1 marker
 * leaves room for a future algorithm without touching stored data.
 *
 * Key material: NOVA_ENCRYPTION_KEY is either a 64-char hex string (the
 * raw 32-byte key, recommended) or any other non-empty string, which is
 * treated as a PASSPHRASE and stretched with scrypt and a FIXED, versioned
 * salt ('nova-at-rest-v1'). Stated trade-off: the fixed salt means no
 * per-secret salt needs storing and the derivation is cached per value, but
 * it also means the same passphrase always yields the same key — this is
 * app-layer protection of a database file, not a KMS, not full-database
 * encryption, and there is no key rotation API (rotating means decrypting
 * and rewriting by hand, stated rather than pretended away).
 *
 * Deliberately NOT encrypted (documented, not hidden): everything else —
 * session tokens, password hashes (already scrypt one-way), file contents,
 * artifact bodies, audit rows. Database-level encryption (SQLite PRAGMA
 * key / Postgres TDE) remains the operator's job; this tranche protects the
 * listed secrets from a stolen database FILE, nothing more.
 */

const PREFIX = 'enc:v1:';
const SCRYPT_SALT = 'nova-at-rest-v1';

let keyCache: { raw: string | undefined; key: Buffer } | null = null;

/** The configured key, or null when encryption is disabled (cached per value). */
function getEncryptionKey(): Buffer | null {
  const raw = process.env.NOVA_ENCRYPTION_KEY;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (keyCache && keyCache.raw === trimmed) return keyCache.key;
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else {
    key = scryptSync(trimmed, SCRYPT_SALT, 32);
  }
  keyCache = { raw: trimmed, key };
  return key;
}

/** Whether new writes will be encrypted (exposed for /api/health-style honesty). */
export function encryptionEnabled(): boolean {
  return getEncryptionKey() !== null;
}

/**
 * Encrypt a secret for storage. Without a key this is the IDENTITY (the
 * value is stored as-is — the honest pre-tranche behavior); with a key it
 * returns the self-describing enc:v1 envelope with a fresh 12-byte IV.
 */
export function encryptSecret(plain: string): string {
  const key = getEncryptionKey();
  if (!key) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypt a stored value. Plaintext passes through untouched (legacy rows
 * keep working forever); an enc:v1 envelope decrypts with the configured
 * key. Returns null — never a wrong value — when the data is encrypted but
 * the key is missing or does not match (tampering fails the GCM tag the
 * same way); callers translate that into an honest, named error.
 */
export function decryptSecret(stored: string): string | null {
  if (!stored.startsWith(PREFIX)) return stored;
  const key = getEncryptionKey();
  if (!key) return null;
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parts[0], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null; // wrong key or tampered ciphertext: the tag check failed
  }
}

/**
 * The honest error message for "the data is encrypted but we cannot open it"
 * — one message for the missing-key and wrong-key cases, because they are
 * indistinguishable from the inside (and that is the truth).
 */
export function cannotDecryptMessage(what: string): string {
  return `${what} is encrypted and NOVA_ENCRYPTION_KEY is missing or wrong — contact the operator`;
}
