import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  observeRequest, recordServerError, getMetrics, resetObservability,
} from '../src/observability.js';

/**
 * Scale & Governance, tranche 7: observability (Phase 7).
 *
 * Coverage: the in-memory pipeline at the unit level (counters by status
 * class, the in-flight gauge settling on finish OR close, the 200-entry
 * recent-request ring newest first, the 50-entry unhandled-error ring) and
 * the admin-only HTTP surface over the wire, reading back the traffic the
 * test itself generated.
 *
 * Honest scope (stated, not hidden): everything is in-memory per process —
 * a restart is the only real reset (resetObservability is a TEST-ONLY
 * escape hatch; there is no reset route). No user attribution, no
 * persistence, no external export. The wire test does NOT fabricate a 500
 * just to see the error ring fill: it asserts serverErrors is empty and
 * relies on the unit ring-cap test for the rest.
 */

// The HTTP test's server opens this temp database. Set BEFORE the
// dynamic import of the server below and never cleaned up mid-suite.
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-obs-')), 'nova.db');
const { server } = await import('../src/server.js');

/** A minimal response stand-in: an EventEmitter with a settable statusCode. */
function fakeRes(status: number): ServerResponse {
  const res = new EventEmitter() as unknown as ServerResponse;
  res.statusCode = status;
  return res;
}

/** One settled fake request. */
function hit(method: string, path: string, status: number): void {
  const res = fakeRes(status);
  observeRequest(method, path, res);
  res.emit('finish');
}

test('getMetrics starts honest: zero counters, parseable startedAt, real uptime and memory', () => {
  resetObservability();
  const m = getMetrics();
  assert.equal(m.requests.total, 0);
  assert.equal(m.requests.inFlight, 0);
  assert.equal(m.requests.status2xx, 0);
  assert.equal(m.requests.status3xx, 0);
  assert.equal(m.requests.status4xx, 0);
  assert.equal(m.requests.status5xx, 0);
  assert.deepEqual(m.recentRequests, []);
  assert.deepEqual(m.serverErrors, []);
  assert.ok(!Number.isNaN(Date.parse(m.startedAt)), 'startedAt is an ISO timestamp');
  assert.ok(m.uptimeSeconds >= 0);
  assert.ok(m.memory.rssMB > 0, 'rss is real process memory, never zero');
  assert.ok(m.memory.heapUsedMB >= 0);
});

test('observeRequest settles on finish: counter, status class, ring, gauge back to zero', () => {
  resetObservability();
  const res = fakeRes(200);
  observeRequest('GET', '/api/health', res);
  assert.equal(getMetrics().requests.inFlight, 1, 'in-flight before the response finishes');
  res.emit('finish');
  const m = getMetrics();
  assert.equal(m.requests.total, 1);
  assert.equal(m.requests.status2xx, 1);
  assert.equal(m.requests.inFlight, 0);
  assert.equal(m.recentRequests.length, 1);
  assert.equal(m.recentRequests[0].method, 'GET');
  assert.equal(m.recentRequests[0].path, '/api/health');
  assert.equal(m.recentRequests[0].status, 200);
  assert.ok(m.recentRequests[0].durationMs >= 0);
  assert.ok(!Number.isNaN(Date.parse(m.recentRequests[0].ts)));
});

test('an aborted connection still settles the gauge, and a response settles exactly once', () => {
  resetObservability();
  const aborted = fakeRes(404);
  observeRequest('GET', '/gone', aborted);
  aborted.emit('close', 'aborted connection, finish never fires');
  assert.equal(getMetrics().requests.inFlight, 0, 'close settles the gauge without finish');

  const both = fakeRes(200);
  observeRequest('GET', '/both', both);
  both.emit('finish');
  both.emit('close', 'close also fires after finish on a normal request');
  const m = getMetrics();
  assert.equal(m.requests.total, 2, 'the settle guard makes double delivery harmless');
  assert.equal(m.recentRequests.filter((r) => r.path === '/both').length, 1);
});

test('concurrent requests are gauged independently', () => {
  resetObservability();
  const a = fakeRes(200);
  const b = fakeRes(200);
  observeRequest('GET', '/a', a);
  observeRequest('POST', '/b', b);
  assert.equal(getMetrics().requests.inFlight, 2);
  a.emit('finish');
  assert.equal(getMetrics().requests.inFlight, 1);
  b.emit('finish');
  assert.equal(getMetrics().requests.inFlight, 0);
  assert.equal(getMetrics().requests.total, 2);
});

test('status classes split honestly: 2xx, 3xx, 4xx and 5xx', () => {
  resetObservability();
  hit('GET', '/ok', 200);
  hit('GET', '/moved', 301);
  hit('GET', '/missing', 404);
  hit('GET', '/boom', 502);
  const c = getMetrics().requests;
  assert.equal(c.status2xx, 1);
  assert.equal(c.status3xx, 1);
  assert.equal(c.status4xx, 1);
  assert.equal(c.status5xx, 1);
  assert.equal(c.total, 4);
});

test('the recent ring caps at 200 and keeps the NEWEST first', () => {
  resetObservability();
  for (let i = 0; i < 205; i += 1) hit('GET', `/r-${i}`, 200);
  const m = getMetrics();
  assert.equal(m.requests.total, 205, 'the COUNTER keeps everything');
  assert.equal(m.recentRequests.length, 200, 'the RING is capped');
  assert.equal(m.recentRequests[0].path, '/r-204', 'newest first');
  assert.equal(m.recentRequests[199].path, '/r-5', 'the oldest five fell off');
});

test('recordServerError keeps the newest 50 unhandled errors, newest first', () => {
  resetObservability();
  for (let i = 0; i < 55; i += 1) recordServerError('POST', `/e-${i}`, `e-${i}`);
  const m = getMetrics();
  assert.equal(m.serverErrors.length, 50);
  assert.equal(m.serverErrors[0].message, 'e-54', 'newest first');
  assert.equal(m.serverErrors[49].message, 'e-5');
  assert.equal(m.serverErrors[0].method, 'POST');
  assert.equal(m.serverErrors[0].path, '/e-54');
  assert.ok(!Number.isNaN(Date.parse(m.serverErrors[0].ts)));
  assert.equal(m.requests.total, 0, 'recorded errors are not requests');
});

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('observability over HTTP: admin-only metrics reflect the wire traffic of this very test', async () => {
  // This test walks several auth-surface routes; its limiting behaviour is
  // covered by ratelimit.test.ts, so the budget is disabled here.
  process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN = '0';
  // The unit tests above share this module's memory with the server; start
  // from a clean slate so every assertion below is about the WIRE traffic
  // of this test alone (the documented test-only escape hatch — the live
  // server has no reset route).
  resetObservability();
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'Content-Type': 'application/json' };
  const authJson = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const stamp = Date.now();
  const reg = (email: string) =>
    fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password-123', name: 'المدير' }) });

  const admin = (await (await reg(`obs-1-${stamp}@nova.test`)).json()) as { token: string };
  const user = (await (await reg(`obs-2-${stamp}@nova.test`)).json()) as { token: string };

  // The surface is admin-only.
  const anonymous = await fetch(`${base}/api/admin/metrics`);
  assert.equal(anonymous.status, 401);
  const forbidden = await fetch(`${base}/api/admin/metrics`, { headers: authJson(user.token) });
  assert.equal(forbidden.status, 403);

  // Real traffic the metrics must reflect: a 404 and a plain 200.
  const missing = await fetch(`${base}/api/observability-no-such-path`);
  assert.equal(missing.status, 404);
  const plans = await fetch(`${base}/api/plans`, { headers: authJson(user.token) });
  assert.equal(plans.status, 200);

  const res = await fetch(`${base}/api/admin/metrics`, { headers: authJson(admin.token) });
  assert.equal(res.status, 200);
  const m = (await res.json()) as {
    startedAt: string;
    uptimeSeconds: number;
    memory: { rssMB: number; heapUsedMB: number };
    requests: { total: number; inFlight: number; status2xx: number; status3xx: number; status4xx: number; status5xx: number };
    recentRequests: Array<{ method: string; path: string; status: number; durationMs: number; ts: string }>;
    serverErrors: Array<{ message: string }>;
  };
  // Registers, the 401, the 403, the 404, /api/plans and more all counted.
  assert.ok(m.requests.total >= 6, `total requests counted (got ${m.requests.total})`);
  assert.ok(m.requests.inFlight >= 1, 'the metrics request itself is in flight while it is served');
  assert.ok(m.requests.status4xx >= 3, 'the 401, 403 and 404 are 4xx');
  assert.ok(m.requests.status2xx >= 3, 'the registers and /api/plans are 2xx');
  const sawMissing = m.recentRequests.find((r) => r.path === '/api/observability-no-such-path');
  assert.ok(sawMissing, 'the 404 is in the recent ring');
  assert.equal(sawMissing?.status, 404);
  const sawPlans = m.recentRequests.find((r) => r.path === '/api/plans');
  assert.ok(sawPlans, 'the 200 is in the recent ring');
  assert.equal(sawPlans?.status, 200);
  assert.ok(!Number.isNaN(Date.parse(m.startedAt)));
  assert.ok(m.uptimeSeconds > 0);
  assert.ok(m.memory.rssMB > 0);
  // Honest absence: this test fabricates no 500, so the error ring is empty.
  assert.deepEqual(m.serverErrors, [], 'no unhandled server errors occurred');

  delete process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN;
  // Close here, not only in the after() hook: the runner can fire root hooks
  // before this test binds its socket, and a listening server keeps the
  // process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
