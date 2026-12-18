import { randomBytes } from 'node:crypto';
import { HttpError } from '../router.js';
import type { DataStore } from '../store/types.js';
import { encryptSecret } from '../crypto.js';

/**
 * Agents & Automation, Phase 6 tranche 5: the integrations hub (OAuth).
 *
 * The hub manages OAuth 2.0 authorization-code connections between a user
 * and external providers (GitHub, Google, Slack, Notion). A provider is
 * enabled only when BOTH of its env vars (client id + client secret) are
 * set — an unconfigured provider answers a clear 400 instead of pretending.
 *
 * Honesty policy, in the spirit of the rest of NOVA:
 * - The full authorization-code flow is implemented, but the token exchange
 *   needs OUTBOUND internet to the provider: in a sandboxed/offline
 *   deployment the exchange fails and the honest answer is a 502, never a
 *   fabricated connection. The default exchange is real code — the only
 *   live-untested part is the provider's side of the handshake.
 * - Tokens are stored as-is by default, with opt-in encryption at rest
 *   when NOVA_ENCRYPTION_KEY is set (Phase 8, tranche 1; src/crypto.ts),
 *   and no automatic refresh either way. Stated, not hidden.
 * - The `state` parameter binds a callback to the user who started the
 *   flow and is SINGLE-USE (cleared on completion), so a callback cannot
 *   be replayed or attached to another user's pending flow.
 * - One connection per user+provider (UNIQUE): re-authorizing replaces the
 *   pending state, and a revoked connection can simply be started again.
 * - This tranche is the CONNECTION layer only: no feature consumes the
 *   stored tokens yet (no outbound actions, no external webhooks firing
 *   workflows — those are later work, not claimed here).
 */

export interface IntegrationProvider {
  id: string;
  displayName: string;
  /** The provider's authorization endpoint (where the user logs in). */
  authorizeUrl: string;
  /** The provider's token endpoint (where the code is exchanged). */
  tokenUrl: string;
  /** Default scope string requested (empty = provider default). */
  scope: string;
  envClientId: string;
  envClientSecret: string;
}

export const INTEGRATION_PROVIDERS: readonly IntegrationProvider[] = [
  {
    id: 'github',
    displayName: 'GitHub',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user',
    envClientId: 'NOVA_INTEGRATION_GITHUB_CLIENT_ID',
    envClientSecret: 'NOVA_INTEGRATION_GITHUB_CLIENT_SECRET',
  },
  {
    id: 'google',
    displayName: 'Google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    envClientId: 'NOVA_INTEGRATION_GOOGLE_CLIENT_ID',
    envClientSecret: 'NOVA_INTEGRATION_GOOGLE_CLIENT_SECRET',
  },
  {
    id: 'slack',
    displayName: 'Slack',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scope: 'users:read',
    envClientId: 'NOVA_INTEGRATION_SLACK_CLIENT_ID',
    envClientSecret: 'NOVA_INTEGRATION_SLACK_CLIENT_SECRET',
  },
  {
    id: 'notion',
    displayName: 'Notion',
    authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    scope: 'basic',
    envClientId: 'NOVA_INTEGRATION_NOTION_CLIENT_ID',
    envClientSecret: 'NOVA_INTEGRATION_NOTION_CLIENT_SECRET',
  },
];

export const INTEGRATION_LIMITS = {
  /** Safety cap on stored connections per user (4 providers exist). */
  maxPerUser: 10,
} as const;

export type IntegrationStatus = 'pending_authorization' | 'connected';

export interface IntegrationRecord {
  id: number;
  user_id: number;
  provider_id: string;
  status: IntegrationStatus;
  scopes: string;
  connected_at: string | null;
  created_at: string;
}

/** A provider plus whether it is usable right now (env read per request). */
export function providerCatalog(): Array<IntegrationProvider & { configured: boolean }> {
  return INTEGRATION_PROVIDERS.map((p) => ({
    ...p,
    configured: Boolean(process.env[p.envClientId]) && Boolean(process.env[p.envClientSecret]),
  }));
}

function requireProviderConfig(providerId: string): { provider: IntegrationProvider; clientId: string; clientSecret: string } {
  const provider = INTEGRATION_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    throw new HttpError(400, `unknown provider "${providerId ?? ''}" — known: ${INTEGRATION_PROVIDERS.map((p) => p.id).join(' | ')}`);
  }
  const clientId = process.env[provider.envClientId];
  const clientSecret = process.env[provider.envClientSecret];
  if (!clientId || !clientSecret) {
    throw new HttpError(400, `provider "${provider.id}" is not configured — set ${provider.envClientId} and ${provider.envClientSecret}`);
  }
  return { provider, clientId, clientSecret };
}

/** The user's connections, WITHOUT tokens or state (never exposed). */
export async function listIntegrations(
  db: DataStore,
  userId: number
): Promise<Array<IntegrationRecord & { provider_name: string }>> {
  const rows = await db.all<IntegrationRecord>(
    'SELECT id, user_id, provider_id, status, scopes, connected_at, created_at FROM integrations WHERE user_id = ? ORDER BY id DESC',
    [userId]
  );
  return rows.map((r) => ({
    ...r,
    provider_name: INTEGRATION_PROVIDERS.find((p) => p.id === r.provider_id)?.displayName ?? r.provider_id,
  }));
}

// ---------- the authorization-code flow ----------

export interface StartFlowResult {
  integrationId: number;
  state: string;
  authorizationUrl: string;
}

/**
 * Starts a flow: creates (or re-arms) the user's pending connection with a
 * fresh single-use state, and returns the URL the user must open to
 * authorize the app at the provider.
 */
export async function startIntegrationFlow(
  db: DataStore,
  userId: number,
  providerId: string,
  redirectUri: string
): Promise<StartFlowResult> {
  const { provider, clientId } = requireProviderConfig(providerId);

  const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM integrations WHERE user_id = ?', [userId]);
  const existing = await db.get<{ id: number }>('SELECT id FROM integrations WHERE user_id = ? AND provider_id = ?', [userId, provider.id]);
  if (!existing && (count?.n ?? 0) >= INTEGRATION_LIMITS.maxPerUser) {
    throw new HttpError(400, `at most ${INTEGRATION_LIMITS.maxPerUser} integrations per user`);
  }

  const state = randomBytes(16).toString('hex');
  const now = new Date().toISOString();
  let integrationId: number;
  if (existing) {
    // Re-arming an existing connection (pending or connected): the old
    // tokens are dropped and a fresh state is issued.
    await db.run(
      'UPDATE integrations SET status = ?, state = ?, access_token = NULL, refresh_token = NULL, redirect_uri = ?, connected_at = NULL, created_at = ? WHERE id = ?',
      ['pending_authorization', state, redirectUri, now, existing.id]
    );
    integrationId = existing.id;
  } else {
    const res = await db.insert(
      'INSERT INTO integrations (user_id, provider_id, status, state, redirect_uri, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [userId, provider.id, 'pending_authorization', state, redirectUri, provider.scope, now]
    );
    integrationId = res.id;
  }

  const url = new URL(provider.authorizeUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  if (provider.scope) url.searchParams.set('scope', provider.scope);
  url.searchParams.set('state', state);

  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'integration.start', `integration ${integrationId}: "${provider.id}" authorization started`,
  ]);
  return { integrationId, state, authorizationUrl: url.toString() };
}

export interface ExchangeResult {
  accessToken: string;
  refreshToken: string | null;
}

/**
 * The real token exchange: a form-encoded POST to the provider's token
 * endpoint, bounded by a 10-second timeout so a dead network fails
 * honestly instead of hanging the request. Errors are thrown as plain
 * Error instances (the caller maps them to an honest 502).
 */
export async function exchangeOAuthCode(
  provider: IntegrationProvider,
  clientId: string,
  clientSecret: string,
  code: string,
  redirectUri: string
): Promise<ExchangeResult> {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const res = await fetch(provider.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const data = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(`token endpoint answered ${res.status}${typeof data.error === 'string' ? `: ${data.error}` : ''}`);
  }
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error(typeof data.error === 'string' ? `provider refused the exchange: ${data.error}` : 'the token endpoint returned no access_token');
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
  };
}

/**
 * Completes a flow: the callback's code + state are matched against the
 * pending row (which carries its provider), the code is exchanged for
 * tokens, and the connection becomes "connected" with the state cleared
 * (single-use). The exchange is injectable so tests can exercise the
 * full flow without a live provider; production uses the real
 * exchangeOAuthCode.
 */
export async function completeIntegrationFlow(
  db: DataStore,
  code: string,
  state: string,
  exchange: (provider: IntegrationProvider, clientId: string, clientSecret: string, code: string, redirectUri: string) => Promise<ExchangeResult> = exchangeOAuthCode
): Promise<IntegrationRecord & { provider_name: string }> {
  if (!code) throw new HttpError(400, 'code is required');
  if (!state) throw new HttpError(400, 'state is required');

  const row = await db.get<{ id: number; user_id: number; provider_id: string; redirect_uri: string }>(
    'SELECT id, user_id, provider_id, redirect_uri FROM integrations WHERE state = ?',
    [state]
  );
  if (!row) throw new HttpError(400, 'unknown or already-used state — start the authorization again');
  const { provider, clientId, clientSecret } = requireProviderConfig(row.provider_id);

  let tokens: ExchangeResult;
  try {
    tokens = await exchange(provider, clientId, clientSecret, code, row.redirect_uri);
  } catch (err) {
    // The code is burned at the provider either way; the row stays pending
    // with its state consumed-honestly: never claim a connection that was
    // not granted. The user starts a fresh authorization.
    await db.run('UPDATE integrations SET state = NULL WHERE id = ?', [row.id]);
    await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
      row.user_id, 'integration.connect',
      `integration ${row.id} ("${provider.id}") exchange failed: ${err instanceof Error ? err.message.slice(0, 160) : 'unknown error'}`,
    ]);
    throw new HttpError(502, `token exchange failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  }

  // Encryption at rest (Phase 8, tranche 1): tokens are encrypted before they
  // touch the database when NOVA_ENCRYPTION_KEY is set; nothing consumes
  // them yet, and the listing never exposed them either way.
  const connectedAt = new Date().toISOString();
  await db.run(
    'UPDATE integrations SET status = ?, state = NULL, access_token = ?, refresh_token = ?, connected_at = ? WHERE id = ?',
    ['connected', encryptSecret(tokens.accessToken), tokens.refreshToken === null ? null : encryptSecret(tokens.refreshToken), connectedAt, row.id]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    row.user_id, 'integration.connect', `integration ${row.id} ("${provider.id}") connected`,
  ]);
  const records = await listIntegrations(db, row.user_id);
  const record = records.find((r) => r.id === row.id);
  if (!record) throw new HttpError(500, 'the connection vanished');
  return record;
}

/** Revokes (deletes) a connection (ownership enforced; 404 otherwise). */
export async function revokeIntegration(db: DataStore, userId: number, integrationId: number): Promise<void> {
  const row = await db.get<{ id: number; provider_id: string }>(
    'SELECT id, provider_id FROM integrations WHERE id = ? AND user_id = ?',
    [integrationId, userId]
  );
  if (!row) throw new HttpError(404, 'Integration not found');
  await db.run('DELETE FROM integrations WHERE id = ?', [row.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'integration.revoke', `integration ${row.id} ("${row.provider_id}") revoked`,
  ]);
}
