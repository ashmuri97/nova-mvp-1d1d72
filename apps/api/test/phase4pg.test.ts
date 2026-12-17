import { test } from 'node:test';
import assert from 'node:assert/strict';
import { translatePlaceholders, PostgresStore, applyPostgresMigrations } from '../src/store/postgres.js';
import type { PgClient, PgPool, PgQueryResult } from '../src/store/postgres.js';
import { MIGRATIONS } from '../src/store/migrations.js';

/**
 * PostgresStore unit suite (Phase 4, Postgres driver tranche).
 *
 * Honest scope: there is no live Postgres server in CI. These tests exercise
 * the driver against an injected fake pool that records every query and
 * returns canned rows — placeholder translation, RETURNING id, transaction
 * client binding/rollback, nested-transaction rejection and the migration
 * runner are all verified without a server. A real Postgres deployment
 * should run the full suite against its server once.
 */

// ---------- placeholder translation ----------

test('translatePlaceholders converts ? to $n in order', () => {
  assert.equal(translatePlaceholders('SELECT * FROM users WHERE id = ? AND email = ?'), 'SELECT * FROM users WHERE id = $1 AND email = $2');
  assert.equal(translatePlaceholders('UPDATE t SET a = ?'), 'UPDATE t SET a = $1');
  assert.equal(translatePlaceholders('SELECT 1'), 'SELECT 1', 'no placeholders → unchanged');
});

test('translatePlaceholders skips ? inside string literals (and handles escaped quotes)', () => {
  assert.equal(
    translatePlaceholders("SELECT * FROM t WHERE name = 'what?' AND id = ?"),
    "SELECT * FROM t WHERE name = 'what?' AND id = $1"
  );
  assert.equal(
    translatePlaceholders("SELECT 'it''s ?' , ?"),
    "SELECT 'it''s ?' , $1",
    'placeholders inside literals are not counted; escaped quotes stay intact'
  );
});

// ---------- fake pool plumbing ----------

interface RecordedQuery { sql: string; params?: unknown[]; }

class FakeClient implements PgClient {
  queries: RecordedQuery[] = [];
  released = false;
  private handler: (sql: string, params?: unknown[]) => PgQueryResult;
  constructor(handler: (sql: string, params?: unknown[]) => PgQueryResult) {
    this.handler = handler;
  }
  async query(sql: string, params?: unknown[]): Promise<PgQueryResult> {
    this.queries.push({ sql, params });
    return this.handler(sql, params);
  }
  release(): void { this.released = true; }
}

class FakePool implements PgPool {
  queries: RecordedQuery[] = [];
  clients: FakeClient[] = [];
  /** Canned response per SQL prefix; default is an empty result. */
  handler: (sql: string, params?: unknown[]) => PgQueryResult = () => ({ rows: [], rowCount: 0 });
  async query(sql: string, params?: unknown[]): Promise<PgQueryResult> {
    this.queries.push({ sql, params });
    return this.handler(sql, params);
  }
  async connect(): Promise<PgClient> {
    const client = new FakeClient(this.handler);
    this.clients.push(client);
    return client;
  }
}

function emptyPool(): FakePool {
  return new FakePool();
}

// ---------- store behavior over the fake pool ----------

test('get returns the first row and undefined when there is no match', async () => {
  const pool = new FakePool();
  pool.handler = () => ({ rows: [{ id: 7, name: 'الصف' }], rowCount: 1 });
  const store = new PostgresStore(pool);
  const row = await store.get<{ id: number; name: string }>('SELECT * FROM t WHERE id = ?', [7]);
  assert.ok(row);
  assert.equal(row.id, 7);
  assert.equal(pool.queries[0].sql, 'SELECT * FROM t WHERE id = $1');
  assert.deepEqual(pool.queries[0].params, [7]);

  const empty = emptyPool();
  assert.equal(await new PostgresStore(empty).get('SELECT 1'), undefined);
});

test('all returns every row and run reports rowCount as changes', async () => {
  const pool = new FakePool();
  pool.handler = (sql) => sql.startsWith('DELETE') ? { rows: [], rowCount: 1 } : { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 };
  const store = new PostgresStore(pool);
  assert.deepEqual(await store.all('SELECT id FROM t'), [{ id: 1 }, { id: 2 }]);
  assert.equal((await store.run('DELETE FROM t WHERE id = ?', [1])).changes, 1);
  assert.equal(pool.queries[1].sql, 'DELETE FROM t WHERE id = $1');
});

test('insert appends RETURNING id and normalizes the id to a number', async () => {
  const pool = new FakePool();
  pool.handler = () => ({ rows: [{ id: 42 }], rowCount: 1 });
  const store = new PostgresStore(pool);
  const res = await store.insert('INSERT INTO t (name) VALUES (?)', ['اسم']);
  assert.equal(res.id, 42);
  assert.match(pool.queries[0].sql, /RETURNING id$/);

  pool.handler = () => ({ rows: [{ id: '17' }], rowCount: 1 });
  assert.equal((await store.insert('INSERT INTO t (name) VALUES (?)', ['x'])).id, 17, 'string ids are coerced');

  pool.handler = () => ({ rows: [], rowCount: 0 });
  await assert.rejects(store.insert('INSERT INTO t (name) VALUES (?)', ['x']), /did not return a row id/);
});

test('the store identifies itself as the postgres dialect without fts', () => {
  const store = new PostgresStore(emptyPool());
  assert.equal(store.dialect, 'postgres');
  assert.equal(store.capabilities.fts, false, 'knowledge search uses the LIKE fallback on this driver');
});

// ---------- transactions ----------

test('a transaction runs on a dedicated client: BEGIN, statements, COMMIT, release', async () => {
  const pool = new FakePool();
  pool.handler = () => ({ rows: [], rowCount: 0 });
  const store = new PostgresStore(pool);

  const out = await store.transaction(async () => {
    await store.run('INSERT INTO t (a) VALUES (?)', [1]);
    return 'done';
  });
  assert.equal(out, 'done');

  assert.equal(pool.queries.length, 0, 'transaction statements never hit the pool');
  assert.equal(pool.clients.length, 1, 'exactly one client is checked out');
  const client = pool.clients[0];
  assert.equal(client.queries[0].sql, 'BEGIN');
  assert.equal(client.queries[1].sql, 'INSERT INTO t (a) VALUES ($1)');
  assert.equal(client.queries[2].sql, 'COMMIT');
  assert.equal(client.released, true, 'the client is always released');
});

test('a failed transaction rolls back, rethrows the original error and still releases', async () => {
  const pool = new FakePool();
  const store = new PostgresStore(pool);
  const boom = new Error('force rollback');
  await assert.rejects(store.transaction(async () => {
    await store.run('INSERT INTO t (a) VALUES (?)', [1]);
    throw boom;
  }), (e: unknown) => e === boom);
  const client = pool.clients[0];
  assert.equal(client.queries[0].sql, 'BEGIN');
  assert.equal(client.queries[client.queries.length - 1].sql, 'ROLLBACK');
  assert.equal(client.released, true);
});

test('nested transactions are rejected with a clear error', async () => {
  const store = new PostgresStore(emptyPool());
  await assert.rejects(store.transaction(async () => {
    await store.transaction(async () => undefined);
  }), /nested transactions/);
});

test('concurrent transactions each get their own client (async-context scoping)', async () => {
  const pool = new FakePool();
  pool.handler = () => ({ rows: [], rowCount: 0 });
  const store = new PostgresStore(pool);

  const run = (label: string) => store.transaction(async () => {
    await store.run('INSERT INTO t (label) VALUES (?)', [label]);
    return label;
  });
  const results = await Promise.all([run('أول'), run('ثانٍ')]);
  assert.deepEqual([...results].sort(), ['أول', 'ثانٍ']);
  assert.equal(pool.clients.length, 2, 'two parallel transactions check out two clients');
  for (const client of pool.clients) {
    assert.ok(client.released, 'every client is released');
    const writes = client.queries.filter((q) => q.sql.startsWith('INSERT'));
    assert.equal(writes.length, 1, 'each transaction sees only its own statement');
  }
});

// ---------- the Postgres migration runner ----------

test('applyPostgresMigrations applies the registry in order and records the ledger', async () => {
  const pool = new FakePool();
  const ledger = new Set<number>();
  pool.handler = (sql, params) => {
    if (sql.startsWith('SELECT version FROM schema_migrations')) return { rows: [...ledger].map((v) => ({ version: v })), rowCount: ledger.size };
    if (sql.startsWith('INSERT INTO schema_migrations')) {
      ledger.add(Number((params ?? [])[0]));
    }
    return { rows: [], rowCount: 0 };
  };

  await applyPostgresMigrations(pool);
  const client = pool.clients[0];
  assert.ok(client.queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')), 'the ledger is created first');
  for (const m of MIGRATIONS) {
    for (const statement of m.postgresSql ?? []) {
      assert.ok(client.queries.some((q) => q.sql === statement), `migration ${m.version} statement is issued`);
    }
    assert.ok([...ledger].includes(m.version), `migration ${m.version} is recorded`);
  }
  assert.ok(client.released, 'the migration client is released');

  // A second run on an up-to-date ledger re-applies nothing. The only DDL is
  // the idempotent ledger bootstrap itself (IF NOT EXISTS on every open).
  const migrationDdl = (client: FakeClient) => client.queries
    .filter((q) => /CREATE TABLE|CREATE INDEX|ALTER TABLE|CREATE VIRTUAL TABLE/.test(q.sql))
    .filter((q) => !q.sql.includes('schema_migrations'))
    .length;
  await applyPostgresMigrations(pool);
  const secondClient = pool.clients[1];
  assert.equal(migrationDdl(secondClient), 0, 'an up-to-date ledger is the gate: nothing re-runs');
});
