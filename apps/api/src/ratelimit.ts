/**
 * Scale & Governance, Phase 7 tranche 2: rate limiting.
 *
 * Fixed-window, in-memory counters per process — deliberately simple, and
 * honest about what that means:
 *   - a restart resets every window, and running multiple API processes gives
 *     their own counters (limits multiply per process) — stated, not hidden.
 *   - it is a fixed window, not a sliding one: a client can burst twice
 *     at a window boundary (up to 2x the limit across two adjacent windows).
 *   - limits are configured per tier through the environment, read live on
 *     every request: NOVA_RATE_LIMIT_AUTH_PER_MIN and NOVA_RATE_LIMIT_API_PER_MIN, where 0
 *     disables the tier explicitly and an invalid value falls back to the
 *     default rather than silently disabling protection.
 *   - the anonymous tier is keyed by client IP; unless the deployment
 *     sanitizes the X-Forwarded-For header at its proxy, or the per-IP limit
 *     can be dodged (the per-user tier is keyed by user id and unaffected).
 *   - register and login share one budget on purpose: alternating endpoints
 *     gains nothing.
 *   - the 429 body carries the retry seconds in its message (no Retry-After
 *     header yet — stated, not hidden).
 */
import { HttpError, type RequestContext } from './router.js';

export type RateLimitTierName = 'auth' | 'api';

export interface RateLimitTier {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export const RATE_LIMIT_DEFAULTS: Record<RateLimitTierName, RateLimitTier> = {
  auth: { limit: 10, windowMs: 60_000 },
  api: { limit: 120, windowMs: 60_000 },
};

/** Tier configuration is live: the environment is read on every call. */
export function rateLimitTier(name: RateLimitTierName): RateLimitTier {
  const envKey = name === 'auth' ? 'NOVA_RATE_LIMIT_AUTH_PER_MIN' : 'NOVA_RATE_LIMIT_API_PER_MIN';
  const parsed = Number(process.env[envKey]);
  const limit = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : RATE_LIMIT_DEFAULTS[name].limit;
  return { limit, windowMs: RATE_LIMIT_DEFAULTS[name].windowMs };
}

interface Bucket {
  count: number;
  windowStart: number;
}

/** All buckets, per process: '<tier>:<key>' → the current window's count. */
const buckets = new Map<string, Bucket>();

/**
 * Consume one unit from a tier's budget for a key. The clock is injectable so
 * tests can exercise window resets deterministically. A disabled tier (limit 0)
 * consumes nothing and always allows. The retry-after is the window remainder,
 * never invented.
 */
export function consumeRateLimit(name: RateLimitTierName, key: string, now: number = Date.now()): RateLimitResult {
  const tier = rateLimitTier(name);
  if (tier.limit === 0) return { allowed: true, remaining: Number.POSITIVE_INFINITY, retryAfterMs: 0 };
  const bucketKey = name + ':' + key;
  let bucket = buckets.get(bucketKey);
  if (!bucket || now >= bucket.windowStart + tier.windowMs) {
    // A stale sweep instead of unbounded growth: if the map is huge, old
    // windows dominate it and starting fresh is cheaper than evicting.
    if (buckets.size > 10_000) buckets.clear();
    // The window starts at the first request in it, not at a wall-clock
    // boundary: the retry-after is always a full window from that request.
    bucket = { count: 0, windowStart: now };
    buckets.set(bucketKey, bucket);
  }
  if (bucket.count >= tier.limit) {
    return { allowed: false, remaining: 0, retryAfterMs: bucket.windowStart + tier.windowMs - now };
  }
  bucket.count++;
  return { allowed: true, remaining: tier.limit - bucket.count, retryAfterMs: 0 };
}

/** Test seam and operational reset: forget every counter. */
export function resetRateLimits(): void {
  buckets.clear();
}

/**
 * Consume or throw: the honest 429 carries the retry seconds in its message.
 * The message is English, like every other server error.
 */
export function enforceRateLimit(name: RateLimitTierName, key: string, now?: number): void {
  const result = consumeRateLimit(name, key, now);
  if (!result.allowed) {
    const seconds = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
    throw new HttpError(429, `rate limit exceeded — try again in ${seconds} seconds`);
  }
}

/**
 * The client IP: the first X-Forwarded-For value (set by a trusted
 * proxy), else the socket's remote address. Honest limit: a proxy that
 * does not sanitize the header lets clients forge it, which weakens only
 * the per-IP tier (the per-user tier is keyed by user id).
 */
export function clientIp(ctx: RequestContext): string {
  const forwarded = ctx.req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  return ctx.req.socket.remoteAddress || 'unknown';
}
