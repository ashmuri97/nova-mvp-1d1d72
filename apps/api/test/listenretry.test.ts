import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { bindWithRetry } from '../src/server.js';

/**
 * Phase 9, tranche 2: port-retry listen regression.
 *
 * server.listen(port, host, cb) registers cb as a one-shot 'listening'
 * listener, and a failed EADDRINUSE attempt never removed it. So a bind
 * that succeeded after N retries fired N+1 stale callbacks: the startup
 * banner printed once per attempt and — far worse — the in-process
 * scheduler/billing/backup timers started once per attempt, giving N
 * sweeps per minute and (with the async Postgres driver) a real
 * duplicate-fire window on due schedules, renewals and backups.
 *
 * This test occupies a port, binds with retries exactly like the real
 * server start, and requires the ready callback to fire exactly once.
 */
test('bindWithRetry fires the ready callback exactly once after port retries', async () => {
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
  const busyPort = (blocker.address() as AddressInfo).port;

  const target = createServer();
  let readyCalls = 0;
  let readyPort = -1;
  await new Promise<void>((resolve, reject) => {
    bindWithRetry(
      target,
      busyPort,
      '127.0.0.1',
      3,
      (actualPort) => {
        readyCalls += 1;
        readyPort = actualPort;
        resolve();
      },
      (message) => reject(new Error(message))
    );
  });

  assert.equal(readyCalls, 1, 'ready must fire exactly once, not once per port attempt');
  assert.notEqual(readyPort, busyPort);

  await new Promise<void>((resolve) => target.close(() => resolve()));
  await new Promise<void>((resolve) => blocker.close(() => resolve()));
});
