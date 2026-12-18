/**
 * Quality & Security, Phase 8 tranche 3: CSRF/origin hardening — an
 * honest, zero-dependency ORIGIN CHECK on state-changing requests.
 *
 * Why this exists at all: the API authenticates with the Authorization
 * header (Bearer tokens) and NEVER cookies — browsers do not attach an
 * Authorization header to a cross-site request, so classic CSRF is
 * structurally mitigated ALREADY. This module is defense in depth, not
 * the primary defense: it closes the gap SECURITY.md documents as
 * "required before cookie auth", ahead of any future cookie work.
 *
 * The rule, stated not hidden:
 *
 * 1. Safe methods (GET/HEAD/OPTIONS) are exempt — navigation, static
 *    files, download links (?token=) and the OAuth callback keep
 *    working exactly as before, in every deployment.
 * 2. Requests WITHOUT an Origin header are exempt — curl, server-side
 *    clients and scripts send none, and nothing about non-browser
 *    clients changes.
 * 3. A state-changing request (POST/PUT/PATCH/DELETE) that DECLARES a
 *    browser Origin unlike this deployment is answered with a named
 *    403 and an anonymous audit row (request.origin_rejected, user_id
 *    NULL — the refusal happens before authentication). Same-origin
 *    SPA calls match by Host, or by the FIRST X-Forwarded-Host value
 *    behind a proxy, compared as host:port case-insensitively; the
 *    scheme is deliberately NOT compared in the default mode because
 *    a proxy's scheme is not knowable server-side (requestOrigin()
 *    guesses it the same way for OAuth redirect URIs).
 * 4. NOVA_ALLOWED_ORIGINS, when set to a non-empty list, REPLACES the
 *    same-host default with an exact allowlist — every declared Origin
 *    on a state-changing request must equal one entry
 *    (scheme://host[:port]; hosts compared case-insensitively, default
 *    ports normalized away by URL parsing). Operators listing
 *    cross-origin partners must include their OWN origin too: the
 *    list is authoritative, stated, not guessed.
 * 5. The literal Origin "null" (sandboxed iframes, privacy contexts,
 *    cross-scheme redirects) is treated as cross-origin and refused:
 *    this platform has no legitimate sandboxed-iframe caller.
 *
 * Honest scope: this checks the DECLARED Origin header only — a client
 * that fully controls its own headers (any non-browser client) can
 * always lie by omission, which is exactly why the Bearer token
 * remains the real boundary and why this is tranche "hardening", not
 * "CSRF prevention". No Referer checks, no Sec-Fetch-Site reliance
 * (absent on older clients and never load-bearing here), no CSRF
 * tokens (meaningless for a header-token API). Behind a misconfigured
 * proxy that forwards neither Host nor X-Forwarded-Host, a legitimate
 * same-origin request can be refused — the check fails CLOSED with a
 * named error, never a silent drop, and the operator's fix is to
 * forward the header or list the origin in NOVA_ALLOWED_ORIGINS.
 */

export type HeadersLike = Record<string, string | string[] | undefined>;

/**
 * Parse NOVA_ALLOWED_ORIGINS: comma-separated exact origins, trimmed,
 * lowercased, empty entries dropped. Undefined or blank → [] — the
 * same-host default mode. An empty LIST after parsing (e.g. ",,")
 * also means the default mode; an operator who wants to refuse all
 * browser Origins has no switch for that (nobody asked, honestly).
 */
export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function headerValue(headers: HeadersLike, name: string): string | undefined {
  const v = headers[name];
  if (Array.isArray(v)) return v.length > 0 ? v[0] : undefined;
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * Normalize one origin for exact comparison: lowercase, default port
 * stripped by URL parsing. Returns null for anything unparseable or
 * not http(s) — an unparseable declared Origin never matches.
 */
function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * This deployment's host:port as seen by the server: the FIRST
 * X-Forwarded-Host value when a proxy forwards one, else the Host
 * header. Lowercased for comparison.
 */
function deploymentHost(headers: HeadersLike): string | undefined {
  const forwarded = headerValue(headers, 'x-forwarded-host');
  const raw = forwarded || headerValue(headers, 'host');
  if (!raw) return undefined;
  return raw.split(',')[0].trim().toLowerCase();
}

/**
 * Strip a trailing default port (":80"/":443") so a Host that spells
 * the default port out matches an Origin that omits it (browsers
 * always omit default ports; some proxies spell them out). An origin
 * and a host that differ ONLY in default port are the same site to
 * this check — the entity controlling the domain controls both.
 */
function stripDefaultPort(host: string): string {
  if (host.endsWith(':443')) return host.slice(0, -4);
  if (host.endsWith(':80')) return host.slice(0, -3);
  return host;
}

/**
 * The boundary check itself. Returns a human-readable rejection
 * reason (used verbatim as the 403 error body and in the audit
 * detail), or null when the request passes. Pure function: no I/O,
 * no state, no clock, safe on untrusted input.
 */
export function originRejection(method: string, headers: HeadersLike, allowedOrigins: string[]): string | null {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  const declared = headerValue(headers, 'origin');
  // No Origin header: a non-browser client. Nothing changes for them.
  if (declared === undefined) return null;
  const origin = declared.trim().toLowerCase();
  // An empty or whitespace-only Origin is not a browser declaration
  // worth refusing — treat it like an absent header.
  if (!origin) return null;

  // The allowlist, when the operator set one, is authoritative:
  // same-host is NOT implicitly allowed anymore.
  if (allowedOrigins.length > 0) {
    const normalized = normalizeOrigin(origin);
    const allowed = normalized !== null
      && allowedOrigins.some((a) => normalizeOrigin(a) === normalized);
    if (allowed) return null;
    return `origin rejected: this state-changing request declared the origin ${origin}, which is not in this deployment's NOVA_ALLOWED_ORIGINS allowlist — the operator must list every legitimate origin, including this deployment's own`;
  }

  // Default mode: same-host comparison, scheme-insensitive.
  if (origin === 'null') {
    return 'origin rejected: this state-changing request declared the origin null (a sandboxed iframe or privacy context) — this platform has no legitimate sandboxed caller; non-browser clients should send no Origin header at all';
  }
  let originHost: string | null = null;
  try {
    originHost = stripDefaultPort(new URL(origin).host.toLowerCase());
  } catch {
    originHost = null;
  }
  const host = deploymentHost(headers);
  if (originHost && host && originHost === stripDefaultPort(host)) return null;
  return `origin rejected: this state-changing request declared the cross-origin ${origin} while this deployment serves ${host || 'an unknown host'} — cross-site browser requests are refused; non-browser clients send no Origin header, and legitimate cross-origin deployments must be listed in NOVA_ALLOWED_ORIGINS`;
}
