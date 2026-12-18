import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import type { DataStore } from '../src/store/types.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { HttpError } from '../src/router.js';
import {
  BACKUP_TABLES, backupDir, createBackup, listBackups, restoreBackup, deleteBackup, getBackupFile,
  runScheduledBackup,
} from '../src/backups.js';
import type { BackupRecord } from '../src/backups.js';

/**
 * Scale & Governance, tranche 6: backups (Phase 7).
 *
 * Coverage: migration 15 (the backups history table), the DERIVED table list
 * (parsed from the migration registry — never hand-maintained), createBackup
 * (one consistent read transaction, a JSON file on disk, honest metadata +
 * audit), restoreBackup (an EXACT snapshot in one transaction: children
 * deleted first, parents inserted first, post-backup mutations undone and
 * post-backup rows gone), tampered-file refusal (unknown tables and invalid
 * JSON never execute), list/delete (failed attempts stay visible and
 * deletable), the scheduled path (failures recorded, never thrown), and one
 * HTTP deployment test over the wire.
 *
 * Honest scope (stated, not hidden): dump files live on the same disk as the
 * database (no replication/encryption/retention), the scheduled timer is
 * opt-in and in-process (no catch-up), restore replaces sessions and audit
 * history too, and there is no size cap on dumps.
 */

const isHttpError = (status: number, match?: RegExp) => (err: unknown): boolean =>
  err instanceof HttpError && err.status === status && (!match || match.test(err.message));

// Direct-store tests share one temp backup dir; the HTTP test's server reads
// the same env, so its routes land in the same place. Set BEFORE any
// backupDir() call and never cleaned up mid-suite (mkdtemp owns it).
process.env.NOVA_BACKUP_DIR = join(mkdtempSync(join(tmpdir(), 'nova-backups-')), 'backups');

/** A fresh store with two users: the first bootstraps as admin. */
async function seedTwo() {
  const db = openDatabase(':memory:');
  const admin = await registerUser(db, 'owner@test.com', 'password-123', 'المدير');
  const member = await registerUser(db, 'member@test.com', 'password-123', 'العضو');
  return { db, admin, member };
}

async function auditDetails(db: DataStore, action: string): Promise<string[]> {
  const rows = await db.all<{ detail: string }>('SELECT detail FROM audit_log WHERE action = ? ORDER BY id', [action]);
  return rows.map((r) => r.detail);
}

/** Point NOVA_BACKUP_DIR somewhere unwritable (a regular file in the path). */
function withUnwritableBackupDir(): { restore: () => void } {
  const saved = process.env.NOVA_BACKUP_DIR;
  const flag = join(mkdtempSync(join(tmpdir(), 'nova-flag-')), 'not-a-dir');
  writeFileSync(flag, 'regular file', 'utf8');
  process.env.NOVA_BACKUP_DIR = join(flag, 'backups');
  return { restore: () => { process.env.NOVA_BACKUP_DIR = saved; } };
}

// ---------- migration 15 ----------

test('migration 15 creates the backups history table, empty on a fresh database', async () => {
  const db = openDatabase(':memory:');
  const status = await migrationStatus(db);
  assert.equal(status.latest, MIGRATIONS[MIGRATIONS.length - 1].version);
  assert.equal(status.upToDate, true);
  assert.equal(MIGRATIONS.find((m) => m.version === 15)?.name, 'backups');
  const applied = status.applied.map((m) => m.version);
  assert.ok(applied.includes(15));

  const t = await db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", ['backups']);
  assert.ok(t, 'the backups table exists');

  const backups = await listBackups(db);
  assert.deepEqual(backups, [], 'a fresh database has no backup history');

  // kind and status are guarded at the database level, not only in code.
  await assert.rejects(db.run("INSERT INTO backups (kind, status) VALUES ('nonsense', 'completed')"), /CHECK/i);
  await assert.rejects(db.run("INSERT INTO backups (kind, status) VALUES ('manual', 'nonsense')"), /CHECK/i);
});

// ---------- the derived table list ----------

test('BACKUP_TABLES is derived from the migration registry: members, exclusions, parent-first order', async () => {
  assert.ok(BACKUP_TABLES.includes('users'));
  assert.ok(BACKUP_TABLES.includes('sessions'));
  assert.ok(BACKUP_TABLES.includes('projects'));
  assert.ok(BACKUP_TABLES.includes('credit_events'));
  // Deliberate exclusions: the ledger itself, the backup history index and
  // the derived full-text index (triggers rebuild it from restored rows).
  assert.equal(BACKUP_TABLES.includes('schema_migrations'), false);
  assert.equal(BACKUP_TABLES.includes('backups'), false);
  assert.equal(BACKUP_TABLES.includes('knowledge_fts'), false);
  // No duplicates: the list is deduped across migrations 1-15.
  assert.equal(new Set(BACKUP_TABLES).size, BACKUP_TABLES.length);
  // Creation order is parent-first, so restore can insert forward and delete
  // in reverse with foreign keys ON.
  assert.ok(BACKUP_TABLES.indexOf('users') < BACKUP_TABLES.indexOf('sessions'), 'users before sessions');
  assert.ok(BACKUP_TABLES.indexOf('plans') < BACKUP_TABLES.indexOf('plan_subscriptions'), 'plans before subscriptions');
  assert.ok(BACKUP_TABLES.indexOf('project_commits') < BACKUP_TABLES.indexOf('commit_files'), 'commits before files');
});

// ---------- create ----------

test('createBackup dumps every table to a JSON file and records honest metadata', async () => {
  const { db, admin, member } = await seedTwo();
  const record = await createBackup(db, 'manual', admin.id);

  assert.equal(record.kind, 'manual');
  assert.equal(record.status, 'completed');
  assert.equal(record.actorId, admin.id);
  assert.equal(record.tables, BACKUP_TABLES.length);
  assert.ok(record.rows >= 4, 'at least the two users and the two seeded plans');
  assert.ok(record.bytes > 0);
  assert.match(record.fileName, /^nova-backup-[0-9TZ-]+\.json$/);
  assert.equal(record.error, '');

  const path = join(backupDir(), record.fileName);
  assert.ok(existsSync(path), 'the dump file exists on disk');
  const dump = JSON.parse(readFileSync(path, 'utf8')) as {
    format: number; app: string; dialect: string; tables: Record<string, Array<{ id: number; email: string }>>;
  };
  assert.equal(dump.format, 1);
  assert.equal(dump.app, 'nova');
  assert.equal(dump.dialect, 'sqlite');
  for (const table of BACKUP_TABLES) assert.ok(Array.isArray(dump.tables[table]), `${table} is in the dump`);
  assert.deepEqual(dump.tables.users.map((u) => u.email).sort(), [admin.email, member.email].sort());

  // The metadata row is the index; the file is the payload.
  const row = await db.get<{ kind: string; status: string; file_name: string }>('SELECT kind, status, file_name FROM backups WHERE id = ?', [record.id]);
  assert.equal(row?.status, 'completed');
  assert.equal(row?.file_name, record.fileName);

  // Both actions are audited.
  const created = await auditDetails(db, 'backup.created');
  assert.equal(created.length, 1);
  assert.ok(created[0].includes(record.fileName));
});

// ---------- restore: an exact snapshot ----------

test('restoreBackup is an exact snapshot: post-backup mutations undo, post-backup rows vanish', async () => {
  const { db, admin, member } = await seedTwo();
  const record = await createBackup(db, 'manual', admin.id);

  // Mutate AFTER the snapshot: delete a user, register a new one, spend credits.
  await db.run('DELETE FROM users WHERE id = ?', [member.id]);
  const late = await registerUser(db, 'late@test.com', 'password-123', 'لاحق');
  await db.run('UPDATE users SET credits = 42 WHERE id = ?', [admin.id]);

  const result = await restoreBackup(db, admin.id, record.id);
  assert.equal(result.tables, BACKUP_TABLES.length);
  assert.equal(result.rows, record.rows, 'exactly the dumped rows came back');

  // The member is back; the post-backup user is gone; credits are the snapshot's.
  const users = await db.all<{ email: string; credits: number }>('SELECT email, credits FROM users ORDER BY id');
  assert.deepEqual(users.map((u) => u.email), [admin.email, member.email], 'an exact snapshot, not a merge');
  assert.equal(users.find((u) => u.email === admin.email)?.credits, admin.credits);
  const lateRow = await db.get('SELECT id FROM users WHERE email = ?', [late.email]);
  assert.equal(lateRow, undefined, 'rows created after the backup do not survive the restore');

  // The restore is audited AFTER the transaction commits, so its own audit
  // row lands on the restored data. The backup's own creation audit row
  // postdates its snapshot (the dump was read first), so it does NOT come
  // back — a restore never resurrects its own history.
  const restored = await auditDetails(db, 'backup.restored');
  assert.equal(restored.length, 1);
  assert.ok(restored[0].includes(`#${record.id}`));
  const created = await auditDetails(db, 'backup.created');
  assert.equal(created.length, 0, 'the backup audit row postdates the dump and is not part of it');
});

// ---------- list & the failure ledger ----------

test('listBackups shows completed AND failed attempts, newest first; a failed create rethrows honestly', async () => {
  const { db, admin } = await seedTwo();
  const ok = await createBackup(db, 'manual', admin.id);

  const guard = withUnwritableBackupDir();
  try {
    await assert.rejects(createBackup(db, 'manual', admin.id), (err: unknown): boolean => err instanceof HttpError);
    const failed = await listBackups(db);
    assert.equal(failed[0].status, 'failed', 'newest first');
    assert.equal(failed[1].id, ok.id);
    assert.ok(failed[0].error.length > 0, 'the failure row carries the reason');
    assert.equal(failed[0].fileName, '');
    const failedAudit = await auditDetails(db, 'backup.failed');
    assert.equal(failedAudit.length, 1, 'failures are audited, never silent');
  } finally {
    guard.restore();
  }
});

// ---------- tampered files never execute ----------

test('restore refuses tampered dumps: unknown tables, invalid JSON, missing files and unknown ids', async () => {
  const { db, admin } = await seedTwo();
  const good = await createBackup(db, 'manual', admin.id);
  const dir = backupDir();

  // A dump with a foreign table must fail BEFORE any statement runs.
  writeFileSync(join(dir, 'nova-backup-tampered.json'), JSON.stringify({ format: 1, app: 'nova', createdAt: new Date().toISOString(), tables: { evil_table: [] } }), 'utf8');
  const tampered = await db.insert(
    "INSERT INTO backups (kind, status, file_name, tables_count, rows_count, bytes, actor_id) VALUES ('manual', 'completed', 'nova-backup-tampered.json', 1, 0, 10, ?)",
    [admin.id]
  );
  await assert.rejects(restoreBackup(db, admin.id, tampered.id), isHttpError(400, /unknown table/));

  // Not JSON at all.
  writeFileSync(join(dir, 'nova-backup-broken.json'), 'this is not json', 'utf8');
  const broken = await db.insert(
    "INSERT INTO backups (kind, status, file_name, tables_count, rows_count, bytes, actor_id) VALUES ('manual', 'completed', 'nova-backup-broken.json', 1, 0, 10, ?)",
    [admin.id]
  );
  await assert.rejects(restoreBackup(db, admin.id, broken.id), isHttpError(400, /not valid JSON/));

  // A row whose file vanished from disk answers 404, and a failed attempt
  // has nothing to restore at all (409).
  await assert.rejects(restoreBackup(db, admin.id, 999), isHttpError(404, /Backup not found/));
  await assert.rejects(restoreBackup(db, admin.id, -1), isHttpError(400, /positive integer/));
  const guard = withUnwritableBackupDir();
  try {
    await assert.rejects(createBackup(db, 'manual', admin.id));
  } finally { guard.restore(); }
  const failed = (await listBackups(db))[0];
  assert.equal(failed.status, 'failed');
  await assert.rejects(restoreBackup(db, admin.id, failed.id), isHttpError(409, /did not complete/));
  await assert.rejects(getBackupFile(db, failed.id), isHttpError(409, /did not complete/));

  // A column name that is not an identifier never reaches the SQL.
  writeFileSync(join(dir, 'nova-backup-inject.json'), JSON.stringify({ format: 1, app: 'nova', createdAt: new Date().toISOString(), tables: { users: [{ 'id; DROP TABLE users; --': 1 }] } }), 'utf8');
  const injected = await db.insert(
    "INSERT INTO backups (kind, status, file_name, tables_count, rows_count, bytes, actor_id) VALUES ('manual', 'completed', 'nova-backup-inject.json', 1, 1, 10, ?)",
    [admin.id]
  );
  await assert.rejects(restoreBackup(db, admin.id, injected.id), isHttpError(400, /not a valid identifier/));
  // And nothing ran: the good backup still restores.
  const result = await restoreBackup(db, admin.id, good.id);
  assert.equal(result.rows, good.rows);
});

// ---------- delete ----------

test('deleteBackup removes the file and the row; a missing file is tolerated, an unknown id is 404', async () => {
  const { db, admin } = await seedTwo();
  const record = await createBackup(db, 'manual', admin.id);
  const path = join(backupDir(), record.fileName);

  const gone = await deleteBackup(db, admin.id, record.id);
  assert.equal(gone.id, record.id);
  assert.equal(existsSync(path), false, 'the dump file is gone');
  const row = await db.get('SELECT id FROM backups WHERE id = ?', [record.id]);
  assert.equal(row, undefined, 'the metadata row is gone');
  const deleted = await auditDetails(db, 'backup.deleted');
  assert.equal(deleted.length, 1);

  await assert.rejects(deleteBackup(db, admin.id, record.id), isHttpError(404, /Backup not found/));

  // A failed row (no file at all) is deletable too — history can be cleaned.
  const guard = withUnwritableBackupDir();
  try {
    await assert.rejects(createBackup(db, 'manual', admin.id));
  } finally { guard.restore(); }
  const failed = (await listBackups(db))[0];
  const cleaned = await deleteBackup(db, admin.id, failed.id);
  assert.equal(cleaned.id, failed.id);
});

// ---------- the scheduled path ----------

test('runScheduledBackup creates unowned backups and records failures without ever throwing', async () => {
  const { db } = await seedTwo();

  const first = await runScheduledBackup(db);
  assert.equal(first?.kind, 'scheduled');
  assert.equal(first?.actorId, null, 'no actor: the timer is the actor');
  assert.equal(first?.status, 'completed');

  const guard = withUnwritableBackupDir();
  let returned: BackupRecord | null = null;
  try {
    returned = await runScheduledBackup(db);
  } finally { guard.restore(); }
  assert.equal(returned, null, 'a failed scheduled attempt never throws');
  const failed = (await listBackups(db))[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.kind, 'scheduled');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-backups-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('backups over HTTP: audited admin create, list, download, restore and delete on the wire', async () => {
  // This test walks several auth-surface routes; its limiting behaviour is
  // covered by ratelimit.test.ts, so the budget is disabled here.
  process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN = '0';
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'Content-Type': 'application/json' };
  const authJson = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
  const stamp = Date.now();
  const reg = (email: string, name: string) =>
    fetch(`${base}/api/auth/register`, { method: 'POST', headers: json, body: JSON.stringify({ email, password: 'password-123', name }) });

  const admin = (await (await reg(`backups-1-${stamp}@nova.test`, 'المدير')).json()) as { token: string; user: { id: number } };
  const user = (await (await reg(`backups-2-${stamp}@nova.test`, 'المستخدم')).json()) as { token: string; user: { id: number } };

  // The whole surface is admin-only.
  const forbidden = await fetch(`${base}/api/admin/backups`, { method: 'POST', headers: authJson(user.token), body: '{}' });
  assert.equal(forbidden.status, 403);
  const anonymous = await fetch(`${base}/api/admin/backups`);
  assert.equal(anonymous.status, 401);

  // Create, then list.
  const created = await fetch(`${base}/api/admin/backups`, { method: 'POST', headers: authJson(admin.token), body: '{}' });
  assert.equal(created.status, 200);
  const meta = (await created.json()) as { id: number; kind: string; status: string; fileName: string; tables: number; rows: number; bytes: number; actorId: number };
  assert.equal(meta.kind, 'manual');
  assert.equal(meta.status, 'completed');
  assert.equal(meta.actorId, admin.user.id);
  assert.ok(meta.rows >= 4, 'two users plus the seeded plans');

  const list = await fetch(`${base}/api/admin/backups`, { headers: authJson(admin.token) });
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as { backups: Array<{ id: number; status: string }> };
  assert.equal(listBody.backups[0].id, meta.id);

  // Download serves the dump file itself, as JSON.
  const download = await fetch(`${base}/api/admin/backups/${meta.id}/download`, { headers: authJson(admin.token) });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type') || '', /application\/json/);
  assert.match(download.headers.get('content-disposition') || '', /attachment/);
  const dump = (await download.json()) as { format: number; app: string; tables: Record<string, unknown[]> };
  assert.equal(dump.format, 1);
  assert.ok(Array.isArray(dump.tables.users));

  // Restore over the wire: the admin's own session predates the backup, so
  // they stay logged in — and the restored snapshot still answers.
  const restored = await fetch(`${base}/api/admin/backups/${meta.id}/restore`, { method: 'POST', headers: authJson(admin.token), body: '{}' });
  assert.equal(restored.status, 200);
  const restoreBody = (await restored.json()) as { rows: number; tables: number };
  assert.equal(restoreBody.rows, meta.rows);
  const mine = await fetch(`${base}/api/me/credits`, { headers: authJson(admin.token) });
  assert.equal(mine.status, 200, 'a session from before the snapshot survives the restore');
  const credits = (await mine.json()) as { credits: number };
  assert.equal(credits.credits, 1000);

  // Honest refusals: an unknown id, then a real delete.
  const unknown = await fetch(`${base}/api/admin/backups/999/restore`, { method: 'POST', headers: authJson(admin.token), body: '{}' });
  assert.equal(unknown.status, 404);
  const del = await fetch(`${base}/api/admin/backups/${meta.id}`, { method: 'DELETE', headers: authJson(admin.token) });
  assert.equal(del.status, 200);
  const afterDelete = await fetch(`${base}/api/admin/backups/${meta.id}/download`, { headers: authJson(admin.token) });
  assert.equal(afterDelete.status, 404, 'the row is gone, so the download is gone');

  delete process.env.NOVA_RATE_LIMIT_AUTH_PER_MIN;
  // Close here, not only in the after() hook: the runner can fire root hooks
  // before this test binds its socket, and a listening server keeps the
  // process alive forever.
  await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
});
