/**
 * Unified data-layer interface (Phase 4, repository unification; async since
 * the PostgresStore tranche).
 *
 * Repository code (auth, budgets, search, tools, artifacts, routes,
 * orchestrator) targets this interface only — never a concrete driver — so
 * the same repository code is served by SQLite (fully implemented and
 * CI-tested in ./sqlite.ts) and PostgreSQL (./postgres.ts). All operations are
 * asynchronous: the pg client is inherently async, and the SQLite driver
 * simply resolves immediately.
 *
 * Portability contract for repository SQL:
 * - Placeholders are positional `?`; the driver translates to its native form.
 * - `insert()` SQL must not append RETURNING or similar: the driver returns
 *   the new row id itself (SQLite lastInsertRowid / Postgres RETURNING id).
 * - No dialect-specific functions in repository SQL (timestamps are passed
 *   as explicit ISO-8601 parameters; DDL defaults live in migrations.ts).
 * - Driver-specific features (e.g. FTS5) are guarded by `capabilities`.
 */

export type Dialect = 'sqlite' | 'postgres';

export interface StoreCapabilities {
  /** Full-text knowledge index (FTS5 on SQLite). When false, search falls back to LIKE. */
  fts: boolean;
}

export interface ExecResult {
  /** Number of rows affected. */
  changes: number;
}

export interface InsertResult {
  /** Id of the inserted row (SQLite rowid / Postgres serial id). */
  id: number;
}

export interface DataStore {
  /** Which dialect this store serves. */
  readonly dialect: Dialect;
  /** Feature flags the repository layer must respect. */
  readonly capabilities: StoreCapabilities;

  /** SELECT a single row, or undefined when there is no match. */
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /** SELECT zero or more rows. */
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** INSERT/UPDATE/DELETE that does not need the new row id. */
  run(sql: string, params?: unknown[]): Promise<ExecResult>;
  /** INSERT returning the new row id. */
  insert(sql: string, params?: unknown[]): Promise<InsertResult>;
  /** Execute a script of one or more statements (migrations, ledger DDL). */
  exec(sql: string): Promise<void>;
  /**
   * Run fn inside a transaction: commit on success, roll back on any error.
   * Re-throws the original error after rollback. fn may be synchronous or
   * asynchronous; the Postgres driver binds the transaction's statements to
   * a dedicated client for the duration (async-context scoped), and the
   * SQLite driver executes fn between BEGIN and COMMIT synchronously.
   */
  transaction<T>(fn: () => T | Promise<T>): Promise<T>;
}

/** One applied or pending schema migration. */
export interface MigrationInfo {
  version: number;
  name: string;
  /** ISO-8601 timestamp; absent on pending migrations. */
  appliedAt?: string;
}

/** Ledger + drift report used by /api/health and tests. */
export interface MigrationStatus {
  driver: Dialect;
  applied: MigrationInfo[];
  pending: MigrationInfo[];
  latest: number;
  /** True when every registered migration has been applied. */
  upToDate: boolean;
}
