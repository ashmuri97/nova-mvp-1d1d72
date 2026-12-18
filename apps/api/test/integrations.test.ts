import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import type { DataStore } from '../src/store/types.js';
import {
  INTEGRATION_PROVIDERS, providerCatalog, listIntegrations,
  startIntegrationFlow, completeIntegrationFlow, revokeIntegration, exchangeOAuthCode,
} from '../src/integrations/hub.js';

/**
 * Agents & Automation, tranche 5: the integrations hub, OAuth 2.0
 * authorization-code connections (Phase 6).
 *
 * Coverage: the provider catalog's configured-honesty (unconfigured
 * providers answer a clear 400, never a fabricated connection), the flow
 * lifecycle (start arms a single-use state; the callback completes it),
 * the real token-exchange function exercised against a LOCAL token
 * server (success, provider-refusal, non-200), the exchange failure path
 * (honest 502, the pending row survives with its state consumed),
 * token-never-exposed listing, ownership and revocation, the per-user
 * cap, migration 11 — plus one HTTP deployment test where the callback
 * runs the REAL exchange and fails honestly (offline or provider
 * refusal) instead of pretending. No live provider is exercised.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-integrations-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededUser(db: DataStore, email: string): Promise<number> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  return user.id;
}

function configureGithub(): void {
  process.env['NOVA_INTEGRATION_GITHUB_CLIENT_ID'] = 'test-github-client-id';
  process.env['NOVA_INTEGRATION_GITHUB_CLIENT_SECRET'] = 'test-github-client-secret';
}

function unconfigureGithub(): void {
  delete process.env['NOVA_INTEGRATION_GITHUB_CLIENT_ID'];
  delete process.env['NOVA_INTEGRATION_GITHUB_CLIENT_SECRET'];
}

const REDIRECT = 'http://127.0.0.1:8787/api/integrations/callback';

// ---------- catalog ----------

test('the provider catalog is honest: unconfigured answers 400, unknown providers list the known ones', async () => {
  unconfigureGithub();
  const catalog = providerCatalog();
  assert.equal(catalog.length, 4);
  assert.deepEqual(catalog.map((p) => p.id).sort(), ['github', 'google', 'notion', 'slack']);
  assert.ok(catalog.every((p) => !p.configured), 'with no env keys set, no provider is configured');

  const db = freshDb();
  const userId = await seededUser(db, 'intg-catalog@nova.test');
  await assert.rejects(
    () => startIntegrationFlow(db, userId, 'github', REDIRECT),
    /provider "github" is not configured — set NOVA_INTEGRATION_GITHUB_CLIENT_ID and NOVA_INTEGRATION_GITHUB_CLIENT_SECRET/
  );
  await assert.rejects(
    () => startIntegrationFlow(db, userId, 'dropbox', REDIRECT),
    /unknown provider "dropbox" — known: github | google | slack | notion/
  );

  configureGithub();
  const configured = providerCatalog().find((p) => p.id === 'github');
  assert.equal(configured?.configured, true, 'env keys make the provider usable');
  assert.equal((await listIntegrations(db, userId)).length, 0, 'a fresh user has no connections');
  unconfigureGithub();
});

// ---------- the flow ----------

test('start arms a single-use state and returns a complete authorization URL', async () => {
  configureGithub();
  const db = freshDb();
  const userId = await seededUser(db, 'intg-start@nova.test');

  const start = await startIntegrationFlow(db, userId, 'github', REDIRECT);
  assert.ok(start.state.length >= 32, 'the state is a long random value');
  const url = new URL(start.authorizationUrl);
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'test-github-client-id');
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('scope'), 'read:user');
  assert.equal(url.searchParams.get('state'), start.state);

  const rows = await db.all<{ status: string; state: string; redirect_uri: string }>(
    'SELECT status, state, redirect_uri FROM integrations WHERE id = ?', [start.integrationId]
  );
  assert.equal(rows[0].status, 'pending_authorization');
  assert.equal(rows[0].state, start.state);
  assert.equal(rows[0].redirect_uri, REDIRECT);

  // Re-arming replaces the state on the SAME row: one connection per user+provider.
  const second = await startIntegrationFlow(db, userId, 'github', REDIRECT);
  assert.equal(second.integrationId, start.integrationId);
  assert.notEqual(second.state, start.state);
  const count = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM integrations WHERE user_id = ?', [userId]);
  assert.equal(count?.n, 1);

  const startAudit = await db.all("SELECT action FROM audit_log WHERE action = 'integration.start'");
  assert.equal(startAudit.length, 2);
  unconfigureGithub();
});

test('the callback completes the flow against a stub exchange, tokens never leave the server, the state is single-use', async () => {
  configureGithub();
  const db = freshDb();
  const userId = await seededUser(db, 'intg-complete@nova.test');
  const start = await startIntegrationFlow(db, userId, 'github', REDIRECT);

  await assert.rejects(() => completeIntegrationFlow(db, '', start.state), /code is required/);
  await assert.rejects(() => completeIntegrationFlow(db, 'code', ''), /state is required/);
  await assert.rejects(() => completeIntegrationFlow(db, 'code', 'deadbeef'), /unknown or already-used state/);

  const seen: Array<Record<string, unknown>> = [];
  const integration = await completeIntegrationFlow(db, 'the-real-code', start.state, async (provider, clientId, clientSecret, code, redirectUri) => {
    seen.push({ provider: provider.id, clientId, clientSecret, code, redirectUri });
    return { accessToken: 'gho_secret-access-token', refreshToken: 'gho_secret-refresh-token' };
  });
  assert.equal(integration.status, 'connected');
  assert.equal(integration.provider_id, 'github');
  assert.equal(integration.provider_name, 'GitHub');
  assert.ok(integration.connected_at);
  assert.deepEqual(seen, [{
    provider: 'github', clientId: 'test-github-client-id', clientSecret: 'test-github-client-secret',
    code: 'the-real-code', redirectUri: REDIRECT,
  }], 'the exchange saw exactly the flow it should');

  const raw = await db.get<{ state: string | null; access_token: string; refresh_token: string }>(
    'SELECT state, access_token, refresh_token FROM integrations WHERE id = ?', [start.integrationId]
  );
  assert.equal(raw?.state, null, 'the state is consumed');
  assert.equal(raw?.access_token, 'gho_secret-access-token');

  // The listing NEVER exposes tokens or state.
  const listed = await listIntegrations(db, userId);
  assert.equal(listed.length, 1);
  assert.ok(!('access_token' in listed[0]));
  assert.ok(!('state' in listed[0]));

  // The used state cannot be replayed.
  await assert.rejects(
    () => completeIntegrationFlow(db, 'another-code', start.state, async () => ({ accessToken: 'x', refreshToken: null })),
    /unknown or already-used state/
  );
  const connectAudit = await db.all("SELECT action FROM audit_log WHERE action = 'integration.connect' AND detail LIKE '%connected%'");
  assert.equal(connectAudit.length, 1);
  unconfigureGithub();
});

test('a failed exchange answers an honest 502, consumes the state, and the flow restarts cleanly', async () => {
  configureGithub();
  const db = freshDb();
  const userId = await seededUser(db, 'intg-fail@nova.test');
  const start = await startIntegrationFlow(db, userId, 'github', REDIRECT);

  await assert.rejects(
    () => completeIntegrationFlow(db, 'burned-code', start.state, async () => { throw new Error('network unreachable'); }),
    (err: unknown) => err instanceof Error && /token exchange failed: network unreachable/.test(err.message) && (err as { status?: number }).status === 502
  );
  const raw = await db.get<{ status: string; state: string | null; access_token: string | null }>(
    'SELECT status, state, access_token FROM integrations WHERE id = ?', [start.integrationId]
  );
  assert.equal(raw?.status, 'pending_authorization', 'no fabricated connection');
  assert.equal(raw?.state, null, 'the burned code consumed the state');
  assert.equal(raw?.access_token, null);
  const failAudit = await db.all<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'integration.connect' AND detail LIKE '%exchange failed%'");
  assert.equal(failAudit.length, 1, 'the failure is audited as-is');

  // Restarting issues a fresh state, and the retry connects.
  const restart = await startIntegrationFlow(db, userId, 'github', REDIRECT);
  const connected = await completeIntegrationFlow(db, 'fresh-code', restart.state, async () => ({ accessToken: 'tok', refreshToken: null }));
  assert.equal(connected.status, 'connected');
  unconfigureGithub();
});

test('the real token exchange, exercised against a local token server', async () => {
  const provider = { ...INTEGRATION_PROVIDERS.find((p) => p.id === 'github')! };

  // Success.
  const okServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const params = new URLSearchParams(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        access_token: 'gho_local_ok',
        refresh_token: 'gho_local_refresh',
        echoed: {
          client_id: params.get('client_id'),
          client_secret: params.get('client_secret'),
          code: params.get('code'),
          redirect_uri: params.get('redirect_uri'),
          grant_type: params.get('grant_type'),
        },
      }));
    });
  });
  await new Promise<void>((resolve) => okServer.listen(0, '127.0.0.1', resolve));
  try {
    const okProvider = { ...provider, tokenUrl: `http://127.0.0.1:${(okServer.address() as AddressInfo).port}/token` };
    const result = await exchangeOAuthCode(okProvider, 'cid', 'csecret', 'code-1', REDIRECT);
    assert.equal(result.accessToken, 'gho_local_ok');
    assert.equal(result.refreshToken, 'gho_local_refresh');
  } finally {
    await new Promise<void>((resolve) => okServer.close(() => resolve()));
  }

  // Provider refusal: 200 with an error object and no token.
  const refuseServer = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'bad_verification_code' }));
  });
  await new Promise<void>((resolve) => refuseServer.listen(0, '127.0.0.1', resolve));
  try {
    const refuseProvider = { ...provider, tokenUrl: `http://127.0.0.1:${(refuseServer.address() as AddressInfo).port}/token` };
    await assert.rejects(
      () => exchangeOAuthCode(refuseProvider, 'cid', 'csecret', 'code-2', REDIRECT),
      /provider refused the exchange: bad_verification_code/
    );
  } finally {
    await new Promise<void>((resolve) => refuseServer.close(() => resolve()));
  }

  // Non-200: the status is reported, not swallowed.
  const errorServer = createServer((_req, res) => {
    res.statusCode = 500;
    res.end('boom');
  });
  await new Promise<void>((resolve) => errorServer.listen(0, '127.0.0.1', resolve));
  try {
    const errorProvider = { ...provider, tokenUrl: `http://127.0.0.1:${(errorServer.address() as AddressInfo).port}/token` };
    await assert.rejects(
      () => exchangeOAuthCode(errorProvider, 'cid', 'csecret', 'code-3', REDIRECT),
      /token endpoint answered 500/
    );
  } finally {
    await new Promise<void>((resolve) => errorServer.close(() => resolve()));
  }
});

// ---------- ownership, revocation, limits, schema ----------

test('connections are user-scoped: strangers see nothing and cannot revoke; revocation allows a fresh start', async () => {
  configureGithub();
  const db = freshDb();
  const userId = await seededUser(db, 'intg-owner@nova.test');
  const strangerId = await seededUser(db, 'intg-stranger@nova.test');
  const start = await startIntegrationFlow(db, userId, 'github', REDIRECT);
  await completeIntegrationFlow(db, 'code', start.state, async () => ({ accessToken: 'tok', refreshToken: null }));

  assert.equal((await listIntegrations(db, strangerId)).length, 0);
  await assert.rejects(() => revokeIntegration(db, strangerId, start.integrationId), /Integration not found/);

  await revokeIntegration(db, userId, start.integrationId);
  assert.equal((await listIntegrations(db, userId)).length, 0);
  const revokeAudit = await db.all("SELECT action FROM audit_log WHERE action = 'integration.revoke'");
  assert.equal(revokeAudit.length, 1);

  // After revocation the provider can simply be started again.
  const again = await startIntegrationFlow(db, userId, 'github', REDIRECT);
  assert.notEqual(again.integrationId, start.integrationId, 'a revoked connection is deleted, the new one is a fresh row');
  unconfigureGithub();
});

test('the per-user cap holds even for hand-written rows; UNIQUE and FK are schema-enforced', async () => {
  configureGithub();
  const db = freshDb();
  const userId = await seededUser(db, 'intg-cap@nova.test');
  for (let i = 0; i < 10; i++) {
    await db.run(
      'INSERT INTO integrations (user_id, provider_id, status, state, redirect_uri, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [userId, 'fake' + i, 'pending_authorization', 'st' + i, REDIRECT, 'basic', new Date().toISOString()]
    );
  }
  await assert.rejects(() => startIntegrationFlow(db, userId, 'github', REDIRECT), /at most 10 integrations per user/);

  // UNIQUE(user_id, provider_id): a second row for the same pair is refused.
  await assert.rejects(
    () => db.run(
      'INSERT INTO integrations (user_id, provider_id, status, state, redirect_uri, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [userId, 'fake0', 'pending_authorization', 'dup', REDIRECT, 'basic', new Date().toISOString()]
    ),
    /UNIQUE/
  );
  // Orphan connections are schema-impossible: the FK refuses the row.
  await assert.rejects(
    () => db.run(
      'INSERT INTO integrations (user_id, provider_id, status, state, redirect_uri, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [999999, 'github', 'pending_authorization', 'orphan', REDIRECT, 'basic', new Date().toISOString()]
    ),
    /FOREIGN KEY/
  );
  unconfigureGithub();
});

test('migration 11 (integrations-hub) registers and lands in the ledger', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(11));
  assert.ok(versions.indexOf(11) > versions.indexOf(10), 'migration 11 follows 10');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.ok(status.applied.some((m) => m.version === 11 && m.name === 'integrations-hub'), 'version 11 is applied and named');
  const table = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'integrations'");
  assert.equal(table.length, 1);
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-integrations-http-')), 'nova.db');
configureGithub();
const { server } = await import('../src/server.js');

after(async () => {
  unconfigureGithub();
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('integration endpoints over HTTP: authorize, honest callback failures, revoke, ownership', async () => {
  // The env keys are read per request; set them here because the earlier
  // tests clean up after themselves.
  configureGithub();
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/integrations`, { headers: {} });
  assert.equal(unauth.status, 401, 'listing integrations requires a session');
  const unauthDelete = await fetch(`${base}/api/integrations/1`, { method: 'DELETE' });
  assert.equal(unauthDelete.status, 401);

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `integrations-http-${Date.now()}@nova.test`, password: 'password-123', name: 'منسّق' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const list = await fetch(`${base}/api/integrations`, { headers: authHeaders });
  const listData = (await list.json()) as { providers: Array<{ id: string; configured: boolean }>; integrations: unknown[] };
  assert.equal(listData.providers.length, 4);
  assert.equal(listData.providers.find((p) => p.id === 'github')?.configured, true, 'the env keys make github usable');
  assert.equal(listData.integrations.length, 0);

  const unauthorizedProvider = await fetch(`${base}/api/integrations/dropbox/authorize`, { method: 'POST', headers: authHeaders });
  assert.equal(unauthorizedProvider.status, 400, 'an unknown provider is refused');

  const authRes = await fetch(`${base}/api/integrations/github/authorize`, { method: 'POST', headers: authHeaders });
  assert.equal(authRes.status, 200);
  const { authorizationUrl } = (await authRes.json()) as { authorizationUrl: string };
  assert.ok(authorizationUrl.startsWith('https://github.com/login/oauth/authorize?'), 'the URL points at the provider');

  // The callback: no session by design, the state binds it to the user.
  const noParams = await fetch(`${base}/api/integrations/callback`);
  assert.equal(noParams.status, 400, 'a code is required');
  const unknownState = await fetch(`${base}/api/integrations/callback?code=x&state=deadbeef`);
  assert.equal(unknownState.status, 400, 'an unknown state is refused');

  // A valid state with a fake code runs the REAL exchange and fails
  // honestly (offline sandbox or provider refusal) — never a fabricated
  // connection.
  const dbHandle = openDatabase(process.env.NOVA_DB_PATH as string);
  const row = await dbHandle.get<{ state: string }>("SELECT state FROM integrations WHERE provider_id = 'github' AND state IS NOT NULL");
  assert.ok(row?.state, 'the authorize call armed a state');
  const callback = await fetch(`${base}/api/integrations/callback?code=fake-code&state=${row.state}`);
  assert.equal(callback.status, 502, 'the real exchange failed honestly');
  const callbackData = (await callback.json()) as { error: string };
  assert.ok(callbackData.error.includes('token exchange failed'), 'the failure is stated, not hidden');
  const after = await dbHandle.get<{ status: string; state: string | null }>("SELECT status, state FROM integrations WHERE provider_id = 'github'");
  assert.equal(after?.status, 'pending_authorization', 'no connection was fabricated');

  // Revocation over HTTP, with ownership.
  const integrationId = (await dbHandle.get<{ id: number }>("SELECT id FROM integrations WHERE provider_id = 'github'"))?.id;
  const revoked = await fetch(`${base}/api/integrations/${integrationId}`, { method: 'DELETE', headers: authHeaders });
  assert.equal(revoked.status, 200);
  const stranger = await fetch(`${base}/api/integrations/999999`, { method: 'DELETE', headers: authHeaders });
  assert.equal(stranger.status, 404, 'an unknown integration is 404');
});
