import { DatabaseSync, StatementSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DataStore, ExecResult, InsertResult, StoreCapabilities } from './types.js';
import { applyMigrations, ftsProbe } from './migrations.js';

const DEFAULT_DB_PATH = join(process.cwd(), 'data', 'nova.db');

/**
 * SQLite driver over the unified DataStore interface (Phase 4).
 *
 * This is the fully implemented, CI-tested driver. Operations are synchronous
 * under the hood (node:sqlite) and exposed as already-resolved promises so
 * the async interface is honored without paying an event-loop hop per row.
 *
 * Transaction note: node:sqlite is synchronous, so a fn that only issues
 * store statements runs entirely between BEGIN and COMMIT — isolation holds.
 * If fn awaits external work, other statements may interleave; keep
 * transaction bodies free of awaits (repository code does).
 *
 * The two SQLite-specific extras (`prepare` and `raw`) are escape hatches for
 * tests and the migration runner, never for application code.
 */
export class SqliteStore implements DataStore {
  readonly dialect = 'sqlite' as const;
  readonly capabilities: StoreCapabilities;
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.capabilities = { fts: ftsProbe(db) };
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<ExecResult> {
    return { changes: Number(this.db.prepare(sql).run(...(params as SQLInputValue[])).changes) };
  }

  async insert(sql: string, params: unknown[] = []): Promise<InsertResult> {
    const res = this.db.prepare(sql).run(...(params as SQLInputValue[]));
    return { id: Number(res.lastInsertRowid) };
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    this.db.exec('BEGIN');
    try {
      const out = await fn();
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
