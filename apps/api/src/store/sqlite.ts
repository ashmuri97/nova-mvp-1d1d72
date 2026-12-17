import { DatabaseSync, StatementSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DataStore, ExecResult, InsertResult, StoreCapabilities } from './types.js';
import { applyMigrations, ftsProbe } from './migrations.js';

const DEFAULT_DB_PATH = join(process.cwd(), 'data', 'nova.db');

/**
 * SQLite driver over the unified DataStore interface (Phase 4).
 *
 * This is the fully implemented, CI-tested driver. Repository code sees only
 * the DataStore methods; the two SQLite-specific extras (`prepare` and `raw`)
 * are escape hatches for tests and the migration runner, never for
 * application code.
 */
export class SqliteStore implements DataStore {
  readonly dialect = 'sqlite' as const;
  readonly capabilities: StoreCapabilities;
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.capabilities = { fts: ftsProbe(db) };
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
    return this.db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
  }

  run(sql: string, params: unknown[] = []): ExecResult {
    return { changes: Number(this.db.prepare(sql).run(...(params as SQLInputValue[])).changes) };
  }

  insert(sql: string, params: unknown[] = []): InsertResult {
    const res = this.db.prepare(sql).run(...(params as SQLInputValue[]));
    return { id: Number(res.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* connection already unwound */ }
      throw err;
    }
  }

  /** Escape hatch for tests: raw statement access. */
  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  /** Escape hatch for driver internals: the underlying connection. */
  get raw(): DatabaseSync {
    return this.db;
  }
}

/**
 * Open (or create) the SQLite database, apply pending migrations and return
 * the unified store. `NOVA_DB_PATH` overrides the default location.
 */
export function openSqliteStore(dbPath: string = process.env.NOVA_DB_PATH || DEFAULT_DB_PATH): SqliteStore {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  applyMigrations(db);
  return new SqliteStore(db);
}
