/**
 * Scale & Governance, Phase 7 tranche 3: TOTP multi-factor authentication.
 *
 * RFC 6238 (TOTP, HMAC-SHA1, 30-second period, 6 digits) implemented on
 * node:crypto — no dependency, no external call. Compatible with standard
 * authenticator apps (Google Authenticator, Aegis, 1Password, …).
 *
 * Honest scope, stated up front:
 *   - drift tolerance is exactly ±1 time step (30s each side), never wider.
 *   - replay protection: the caller records the accepted timestep; a code
 *     at or before the recorded timestep is refused, so one code cannot be
 *     spent twice inside its validity window.
 *   - the secret travels to the authenticator once, via the enrollment
 *     response; NOVA never renders QR codes itself (the client shows the
 *     otpauth:// URL and the raw secret for manual entry).
 *   - no backup codes, no TOTP secret encryption at rest, and no second
 *     factor type (SMS/push/WebAuthn) — this tranche is TOTP only.
 */
import { createHmac, randomBytes } from 'node:crypto';

/** RFC 4648 base32 (A-Z, 2-7), the alphabet every authenticator expects. */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 6238 parameters: 30-second steps, 6 digits, HMAC-SHA1. */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** How far from "now" a code is still accepted, in time steps (±1). */
export const TOTP_DRIFT_STEPS = 1;

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  if (clean.length === 0 || /[^A-Z2-7]/.test(clean)) {
    throw new Error('invalid base32 input');
  }
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A fresh enrollment secret: 20 random bytes (160 bits) in base32. */
export function generateMfaSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The 6-digit code for one time step, per RFC 4226's dynamic truncation. */
export function totpCodeAt(secret: string, timestep: number): string {
  const key = base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestep)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const code = (binary % 10 ** TOTP_DIGITS).toString().padStart(TOTP_DIGITS, '0');
  return code;
}

/**
 * Verify a 6-digit code against the secret at "now" with ±1 step drift.
 * Returns the accepted timestep (for the caller to record as replay guard),
 * or null when nothing matches — including when the code is valid but at or
 * before lastUsedTimestep (a replay).
 */
export function verifyTotpCode(
  secret: string,
  code: string,
  now: number = Date.now(),
  lastUsedTimestep?: number
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / (TOTP_STEP_SECONDS * 1000));
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return null;
  }
  if (key.length < 10) return null; // a real enrollment secret is 160 bits
  for (let drift = -TOTP_DRIFT_STEPS; drift <= TOTP_DRIFT_STEPS; drift++) {
    const timestep = current + drift;
    if (lastUsedTimestep !== undefined && timestep <= lastUsedTimestep) continue;
    // Constant-time compare against each candidate, so a leaked timing
    // signal cannot reveal how many digits matched.
    const expected = totpCodeAt(secret, timestep);
    if (expected.length === code.length && timingSafeEqualStrings(expected, code)) {
      return timestep;
    }
  }
  return null;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The otpauth:// URL every authenticator app can enroll from. */
export function mfaOtpauthUrl(secret: string, account: string, issuer = 'NOVA'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
