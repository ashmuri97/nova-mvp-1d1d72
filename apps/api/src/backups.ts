import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { HttpError } from './router.js';
import type { DataStore } from './store/types.js';
import { MIGRATIONS } from './store/migrations.js';
import { encryptSecret, decryptSecret, cannotDecryptMessage } from './crypto.js';

/**
 * Scale & Governance, Phase 7 tranche 6: backups — honest.
 *
 * A backup is a logical dump: every application table read through the
 * unified DataStore and serialized to one JSON file on the server's
 * filesystem. Restore is an EXACT SNAPSHOT, never a merge — inside one
 * transaction every application table is emptied and the dump's rows are
 * inserted back (delete children-first, insert parents-first, both orders
 * derived from the migration registry). The full-text index is not dumped:
 * it is derived data, and the existing triggers keep it in sync with the
 * restored rows.
 *
 * The table list is DERIVED from MIGRATIONS (never hand-maintained): the
 * registry is the single source of truth for what a NOVA database contains.
 * `schema_migrations` (the ledger itself) and `backups` (operational
 * metadata about files, not user data) are deliberately excluded.
 *
 * Honest scope (stated, not hidden):
 * - Backup files live on the SAME DISK as the process by default
 *   (NOVA_BACKUP_DIR) — no off-site replication, no encryption, no
 *   retention policy. A disk failure takes the database and its backups
 *   together; copying the directory elsewhere is the operator's job.
 * - Scheduled backups are opt-in (NOVA_BACKUP_INTERVAL_MIN, default off)
 *   and in-process: the timer dies with the process and missed windows are
 *   never backfilled — exactly like the workflow scheduler and the billing
 *   sweep.
 * - Restore replaces EVERYTHING, including sessions and audit history, so
 *   an admin restoring an older backup may log themselves out (their
 *   session postdates the snapshot). That is inherent to a snapshot.
 * - The dump is one consistent transaction on SQLite (the synchronous
 *   driver); the Postgres driver is unit-tested against a fake pool only,
 *   like the rest of PostgresStore.
 * - There is NO size cap and NO incremental/deduplicated storage: a dump
 *   scales with the database, every time.
 */

/** One dump file's top-level shape (format 1). */
export interface BackupDump {
  format: 1;
  app: 'nova';
  createdAt: string;
  dialect: string;
  tables: Record<string, Array<Record<string, string | number | boolean | null>>>;
}

/** One backups-table row, as the API surfaces it. */
export interface BackupRecord {
  id: number;
  kind: 'manual' | 'scheduled';
  status: 'completed' | 'failed';
  fileName: string;
  tables: number;
  rows: number;
  bytes: number;
  error: string;
  actorId: number | null;
  createdAt: string;
}

type BackupRow = {
  id: number; kind: string; status: string; file_name: string; tables_count: number; rows_count: number;
  bytes: number; error: string; actor_id: number | null; created_at: string;
};

const TABLE_IN_DUMP_RE = /CREATE TABLE IF NOT EXISTS ([a-z_][a-z0-9_]*)/g;

/**
 * Every application table, in migration (creation) order — parents before
 * children, so restore can insert forward and delete in reverse.
 */
export const BACKUP_TABLES: string[] = (() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const migration of MIGRATIONS) {
    // Raw SQL statements, plus the SOURCE of procedural steps (migrations 2
    // and 12 create real tables inside sqliteProcedural) — the same registry
    // either way, still never hand-maintained.
    const sources = [...(migration.sqliteSql ?? [])];
    if (migration.sqliteProcedural) sources.push(String(migration.sqliteProcedural));
    for (const stmt of sources) {
      TABLE_IN_DUMP_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = TABLE_IN_DUMP_RE.exec(stmt)) !== null) {
        const name = match[1];
        if (name === 'schema_migrations' || name === 'backups') continue;
        if (!seen.has(name)) { seen.add(name); out.push(name); }
      }
    }
  }
  return out;
})();

/** Backup files always carry this shape (defense in depth on read-back). */
const FILE_NAME_RE = /^nova-backup-[A-Za-z0-9-]+\.json$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Where dump files live: NOVA_BACKUP_DIR, else beside the SQLite database. */
export function backupDir(): string {
  if (process.env.NOVA_BACKUP_DIR) return process.env.NOVA_BACKUP_DIR;
  if (process.env.NOVA_DB_PATH) return join(dirname(process.env.NOVA_DB_PATH), 'backups');
  return join(process.cwd(), 'data', 'backups');
}

async function audit(db: DataStore, userId: number | null, action: string, detail: string): Promise<void> {
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [userId, action, detail]);
}

function toRecord(r: BackupRow): BackupRecord {
  return {
    id: r.id,
    kind: r.kind as BackupRecord['kind'],
    status: r.status as BackupRecord['status'],
    fileName: r.file_name,
    tables: Number(r.tables_count),
    rows: Number(r.rows_count),
    bytes: Number(r.bytes),
    error: r.error,
    actorId: r.actor_id,
    createdAt: r.created_at,
  };
}

/** Record a failed attempt honestly, then rethrow: failure is never silent. */
async function recordFailure(db: DataStore, kind: string, actorId: number | null, err: unknown): Promise<void> {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  await db.run(
    'INSERT INTO backups (kind, status, file_name, error, actor_id) VALUES (?, ?, ?, ?, ?)',
    [kind, 'failed', '', message, actorId]
  ).catch(() => { /* the failure ledger write itself failed; nothing more to do */ });
  await audit(db, actorId, 'backup.failed', `${kind} backup failed: ${message}`)
    .catch(() => { /* same honesty as the billing sweep */ });
}

// ---------- create ----------

/**
 * Dump every application table (inside one read transaction — a consistent
 * snapshot, not a table-by-table race) and write it to a JSON file. Manual
 * backups carry the acting admin; scheduled ones carry no actor. Any failure
 * leaves a 'failed' row plus an audit row and rethrows.
 */
export async function createBackup(db: DataStore, kind: 'manual' | 'scheduled', actorId: number | null): Promise<BackupRecord> {
  const createdAt = new Date().toISOString();
  let json: string;
  let rowsCount = 0;
  try {
    const tables: BackupDump['tables'] = {};
    await db.transaction(async () => {
      for (const table of BACKUP_TABLES) {
        const rows = await db.all<Record<string, unknown>>(`SELECT * FROM ${table}`);
        tables[table] = rows as BackupDump['tables'][string];
        rowsCount += rows.length;
      }
    });
    const dump: BackupDump = { format: 1, app: 'nova', createdAt, dialect: db.dialect, tables };
    json = JSON.stringify(dump);
    // Encryption at rest (Phase 8, tranche 1): the file on disk is the
    // encrypted envelope when NOVA_ENCRYPTION_KEY is set (plaintext file as
    // before otherwise). The bytes metadata and audit report the STORED
    // size — what is actually on disk, never the plaintext size.
    const stored = encryptSecret(json);
    const fileName = `nova-backup-${createdAt.replace(/[:.]/g, '-')}.json`;
    mkdirSync(backupDir(), { recursive: true });
    writeFileSync(join(backupDir(), fileName), stored, 'utf8');
    const res = await db.insert(
      `INSERT INTO backups (kind, status, file_name, tables_count, rows_count, bytes, actor_id)
       VALUES (?, 'completed', ?, ?, ?, ?, ?)`,
      [kind, fileName, BACKUP_TABLES.length, rowsCount, Buffer.byteLength(stored, 'utf8'), actorId]
    );
    await audit(db, actorId, 'backup.created',
      `${kind} backup #${res.id}: ${BACKUP_TABLES.length} tables, ${rowsCount} rows, ${Buffer.byteLength(stored, 'utf8')} bytes (${fileName})`);
    const row = await db.get<BackupRow>('SELECT * FROM backups WHERE id = ?', [res.id]);
    return toRecord(row!);
  } catch (err) {
    await recordFailure(db, kind, actorId, err);
    throw err instanceof HttpError ? err : new HttpError(500, `Backup failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
}

// ---------- list / read ----------

/** The newest backup attempts first (both completed and failed — history is history). */
export async function listBackups(db: DataStore, limit = 50): Promise<BackupRecord[]> {
  const capped = Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
  const rows = await db.all<BackupRow>('SELECT * FROM backups ORDER BY id DESC LIMIT ?', [capped]);
  return rows.map(toRecord);
}

async function getBackupMeta(db: DataStore, id: number): Promise<BackupRecord> {
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Backup id must be a positive integer');
  const row = await db.get<BackupRow>('SELECT * FROM backups WHERE id = ?', [id]);
  if (!row) throw new HttpError(404, 'Backup not found');
  return toRecord(row);
}

/**
 * Parse and validate a dump file. Everything is checked before a single
 * statement runs: a tampered or foreign file must fail with a clear 400,
 * never execute. Column names are validated as identifiers and values as
 * JSON primitives, so nothing in the file can become SQL.
 */
function parseBackupFile(fileName: string): BackupDump {
  const path = join(backupDir(), fileName);
  if (!existsSync(path)) throw new HttpError(404, 'Backup file is missing on disk');
  let dump: unknown;
  try {
    // A dump written with a key is encrypted on disk; restore decrypts it
    // transparently. A missing/wrong key is an honest 409 BEFORE any
    // statement runs — the operator must configure the key, not get a
    // mangled restore.
    const plain = decryptSecret(readFileSync(path, 'utf8'));
    if (plain === null) throw new HttpError(409, cannotDecryptMessage('this backup file'));
    dump = JSON.parse(plain);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Backup file is not valid JSON');
  }
  if (typeof dump !== 'object' || dump === null) throw new HttpError(400, 'Backup file is not an object');
  const d = dump as Partial<BackupDump>;
  if (d.format !== 1) throw new HttpError(400, 'Unsupported backup format (expected 1)');
  if (d.app !== 'nova') throw new HttpError(400, 'Not a NOVA backup file');
  if (typeof d.createdAt !== 'string') throw new HttpError(400, 'Backup file is missing its timestamp');
  const tables = d.tables;
  if (typeof tables !== 'object' || tables === null || Array.isArray(tables)) {
    throw new HttpError(400, 'Backup file has no tables object');
  }
  const known = new Set(BACKUP_TABLES);
  for (const [table, rows] of Object.entries(tables)) {
    if (!known.has(table)) throw new HttpError(400, `Backup file contains an unknown table '${table}'`);
    if (!Array.isArray(rows)) throw new HttpError(400, `Backup file table '${table}' is not an array`);
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    for (const column of columns) {
      if (!IDENT_RE.test(column)) throw new HttpError(400, `Backup file column '${column}' is not a valid identifier`);
    }
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) {
        throw new HttpError(400, `Backup file table '${table}' has a non-object row`);
      }
      if (Object.keys(row).length !== columns.length) {
        throw new HttpError(400, `Backup file table '${table}' has inconsistent rows`);
      }
      for (const value of Object.values(row)) {
        if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
          throw new HttpError(400, `Backup file table '${table}' has a non-primitive value`);
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new HttpError(400, `Backup file table '${table}' has a non-finite number`);
        }
      }
    }
  }
  return { format: 1, app: 'nova', createdAt: d.createdAt, dialect: String(d.dialect ?? ''), tables };
}

/** The metadata row plus the raw file contents (the download route). */
export async function getBackupFile(db: DataStore, id: number): Promise<{ meta: BackupRecord; json: string }> {
  const meta = await getBackupMeta(db, id);
  if (meta.status !== 'completed' || !meta.fileName) throw new HttpError(409, 'Backup did not complete; there is no file');
  if (!FILE_NAME_RE.test(meta.fileName)) throw new HttpError(409, 'Backup record has no file name');
  const path = join(backupDir(), meta.fileName);
  if (!existsSync(path)) throw new HttpError(404, 'Backup file is missing on disk');
  return { meta, json: readFileSync(path, 'utf8') };
}

// ---------- restore ----------

/**
 * Restore is an exact snapshot, in ONE transaction: every application table
 * is emptied (children first — foreign keys are ON) and the dump's rows are
 * inserted back (parents first). Tables absent from the dump end up empty —
 * the dump IS the database afterwards. The restore itself is audited only
 * after the transaction commits, so the audit row lands on the restored
 * data (the pre-restore audit history is itself part of the snapshot).
 */
export async function restoreBackup(db: DataStore, actorId: number, id: number): Promise<{ id: number; tables: number; rows: number; createdAt: string }> {
  const meta = await getBackupMeta(db, id);
  if (meta.status !== 'completed' || !meta.fileName) throw new HttpError(409, 'Backup did not complete; there is nothing to restore');
  if (!FILE_NAME_RE.test(meta.fileName)) throw new HttpError(409, 'Backup record has no file name');
  const dump = parseBackupFile(meta.fileName);
  let inserted = 0;
  await db.transaction(async () => {
    for (const table of [...BACKUP_TABLES].reverse()) {
      await db.run(`DELETE FROM ${table}`);
    }
    for (const table of BACKUP_TABLES) {
      const rows = dump.tables[table] ?? [];
      if (rows.length === 0) continue;
      const columns = Object.keys(rows[0]);
      const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
      for (const row of rows) {
        await db.run(sql, columns.map((c) => row[c]));
        inserted++;
      }
    }
  });
  await audit(db, actorId, 'backup.restored',
    `actor ${actorId} restored backup #${id} (${meta.fileName}, ${meta.createdAt}): ${BACKUP_TABLES.length} tables replaced, ${inserted} rows inserted`);
  return { id, tables: BACKUP_TABLES.length, rows: inserted, createdAt: meta.createdAt };
}

// ---------- delete ----------

/** Remove a backup's file and its row. A failed row (no file) can be deleted too. */
export async function deleteBackup(db: DataStore, actorId: number, id: number): Promise<{ id: number }> {
  const meta = await getBackupMeta(db, id);
  if (meta.fileName && FILE_NAME_RE.test(meta.fileName)) {
    try {
      unlinkSync(join(backupDir(), meta.fileName));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new HttpError(500, `Backup file could not be removed: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
    }
  }
  await db.transaction(async () => {
    await db.run('DELETE FROM backups WHERE id = ?', [id]);
    await audit(db, actorId, 'backup.deleted', `actor ${actorId} deleted backup #${id} (${meta.fileName || 'no file'})`);
  });
  return { id };
}

// ---------- scheduled backups ----------

/**
 * One scheduled attempt: a failure is recorded (failed row + audit row) and
 * returned as null — the timer must never crash the process. The next
 * attempt is the next interval, never an immediate retry.
 */
export async function runScheduledBackup(db: DataStore): Promise<BackupRecord | null> {
  try {
    return await createBackup(db, 'scheduled', null);
  } catch {
    return null; // createBackup already recorded the failure honestly
  }
}

/**
 * The opt-in in-process timer: NOVA_BACKUP_INTERVAL_MIN whole minutes, off
 * unless explicitly configured (0 or an invalid value disables it, exactly
 * like the rate-limit tiers). Unref'd and in-flight-guarded, like the other
 * in-process sweeps. It lives and dies with the process — no catch-up.
 */
export function startBackupTimer(db: DataStore): NodeJS.Timeout | null {
  const minutes = Number(process.env.NOVA_BACKUP_INTERVAL_MIN || 0);
  if (!Number.isInteger(minutes) || minutes < 1) return null;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runScheduledBackup(db).finally(() => { running = false; });
  }, minutes * 60_000);
  timer.unref();
  console.log(`[nova] scheduled backups every ${minutes} minute(s) into ${backupDir()}`);
  return timer;
}
