import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser, loginUser } from '../src/auth.js';
import { searchProjectKnowledge } from '../src/search/search.js';
import { getUserBudget, setUserBudget, budgetStatus } from '../src/budget.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { SqliteStore } from '../src/store/sqlite.js';
import type { DataStore } from '../src/store/types.js';
import { HttpError } from '../src/router.js';

/**
 * Phase 4 (repository unification + real migrations) test suite.
 * Covers the migration ledger, pre-ledger convergence, the unified store
 * interface, and the schema-state report on /api/health.
 */

let tmpCounter = 0;
function freshDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'nova-phase4-' + (tmpCounter++) + '-')), 'nova.db');
}

// ---------- migration registry ----------

test('the migration registry is strictly versioned and complete for both dialects', () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.deepEqual(versions, [...Array(versions.length)].map((_, i) => i + 1), 'versions must be 1..N without gaps');
  for (const m of MIGRATIONS) {
    assert.ok(m.name, `migration ${m.version} has a name`);
    const hasSql = (m.sqliteSql ?? []).length > 0 || m.sqliteProcedural !== undefined;
    assert.ok(hasSql, `migration ${m.version} carries SQLite SQL`);
    assert.ok((m.postgresSql ?? []).length > 0, `migration ${m.version} carries Postgres SQL`);
  }
});

// ---------- ledger on a fresh database ----------

test('a fresh database applies every migration and records the ledger', async () => {
  const store = openDatabase(freshDbPath());
  const status = await migrationStatus(store);
  assert.equal(status.driver, 'sqlite');
  assert.equal(status.upToDate, true, 'no pending migrations on a fresh database');
  assert.deepEqual(status.applied.map((m) => m.version), MIGRATIONS.map((m) => m.version));
  assert.equal(status.latest, MIGRATIONS[MIGRATIONS.length - 1].version);
  for (const m of status.applied) {
    assert.ok(m.appliedAt && !Number.isNaN(Date.parse(m.appliedAt)), 'applied_at is a valid ISO timestamp');
  }
});

test('reopening an up-to-date database re-applies nothing (ledger is the gate)', async () => {
  const path = freshDbPath();
  const first = openDatabase(path);
  const firstApplied = (await migrationStatus(first)).applied.map((m) => `${m.version}@${m.appliedAt}`);
  await registerUser(first, 'reopen@example.com', 'password-123', 'Reopener');
  first.raw.close();

  const second = openDatabase(path);
  const secondApplied = (await migrationStatus(second)).applied.map((m) => `${m.version}@${m.appliedAt}`);
  assert.deepEqual(secondApplied, firstApplied, 'ledger rows are untouched by a second open');
  const again = await loginUser(second, 'reopen@example.com', 'password-123');
  assert.ok(again.token, 'data written before the reopen survives');
});

test('a pre-ledger (legacy) database converges: no-ops re-run, ledger back-fills, data survives', async () => {
  const path = freshDbPath();
  const legacy = openDatabase(path);
  const user = await registerUser(legacy, 'legacy@example.com', 'password-123', 'Legacy');
  legacy.raw.exec('DROP TABLE schema_migrations'); // simulate a database from before Phase 4

  const converged = openDatabase(path);
  const status = await migrationStatus(converged);
  assert.equal(status.upToDate, true, 'the ledger back-fills after convergence');
  assert.deepEqual(status.applied.map((m) => m.version), MIGRATIONS.map((m) => m.version));
  const login = await loginUser(converged, 'legacy@example.com', 'password-123');
  assert.equal(login.user.id, user.id, 'existing rows are untouched by convergence');
});

// ---------- unified store interface ----------

test('the store interface runs portable repository code end to end', async () => {
  const store: DataStore = openDatabase(freshDbPath());
  assert.equal(store.dialect, 'sqlite');
  const user = await registerUser(store, 'store@example.com', 'password-123', 'Store');
  assert.equal(typeof user.id, 'number');

  const insert = await store.insert("INSERT INTO projects (user_id, name, description) VALUES (?, ?, 'وصف')", [user.id, 'مشروع الواجهة']);
  assert.ok(insert.id > 0, 'insert returns the new row id');
  const project = await store.get<{ name: string }>('SELECT name FROM projects WHERE id = ?', [insert.id]);
  assert.ok(project);
  assert.equal(project.name, 'مشروع الواجهة');

  const projects = await store.all<{ id: number }>('SELECT id FROM projects WHERE user_id = ?', [user.id]);
  assert.equal(projects.length, 1);

  const upd = await store.run('UPDATE projects SET description = ? WHERE id = ?', ['محدّث', insert.id]);
  assert.equal(upd.changes, 1, 'run reports affected rows');
});

test('transactions commit on success and roll back on failure', async () => {
  const store = openDatabase(freshDbPath());
  const user = await registerUser(store, 'tx@example.com', 'password-123', 'Tx');
  const committed = await store.transaction(async () => {
    const res = await store.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'ثابت']);
    return res.id;
  });
  assert.equal((await store.get('SELECT id FROM projects WHERE id = ?', [committed])) !== undefined, true, 'committed work persists');

  await assert.rejects(store.transaction(async () => {
    await store.run('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'ملغى']);
    throw new HttpError(400, 'force rollback');
  }), (e: unknown) => e instanceof HttpError);
  assert.equal((await store.get('SELECT id FROM projects WHERE name = ?', ['ملغى'])) === undefined, true, 'rolled-back work disappears');
});

test('repository modules depend only on the DataStore interface', async () => {
  const store: SqliteStore = openDatabase(freshDbPath());
  const user = await registerUser(store, 'modules@example.com', 'password-123', 'Modules');
  const project = await store.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع البحث']);
  await store.run("INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, 'خطة.txt', 'text/plain', 12, ?)", [
    project.id, user.id, 'خطة الإطلاق في الربع الأول من العام',
  ]);

  const found = await searchProjectKnowledge(store, project.id, 'الربع الأول');
  assert.ok(found.hits.length >= 1, 'knowledge search works through the interface');
  assert.ok(['fts5', 'like'].includes(found.engine));

  await setUserBudget(store, user.id, 50);
  assert.equal(await getUserBudget(store, user.id), 50);
  const scopes = await budgetStatus(store, user.id, project.id);
  assert.equal(scopes.length, 2);
  assert.equal(scopes[0].limit, 50);
});

// ---------- HTTP layer: schema state on /api/health ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-p4-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('GET /api/health reports driver, capabilities and the migration ledger', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await fetch(`${base}/api/health`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    status: string;
    db: {
      driver: string;
      capabilities: { fts: boolean };
      migrations: { applied: Array<{ version: number; name: string }>; pending: unknown[]; latest: number; upToDate: boolean };
    };
  };
  assert.equal(data.status, 'ok');
  assert.equal(data.db.driver, 'sqlite');
  assert.equal(typeof data.db.capabilities.fts, 'boolean');
  assert.equal(data.db.migrations.upToDate, true, 'the deployment is fully migrated');
  assert.deepEqual(data.db.migrations.pending, []);
  assert.deepEqual(
    data.db.migrations.applied.map((m) => m.version),
    MIGRATIONS.map((m) => m.version),
    'the ledger is exposed over HTTP'
  );
});
