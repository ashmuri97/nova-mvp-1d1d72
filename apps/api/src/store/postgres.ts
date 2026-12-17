/**
 * PostgreSQL driver over the unified DataStore interface (the PostgresStore
 * tranche, completing Postgres traffic support at the data layer).
 *
 * The platform ships with zero runtime dependencies and uses SQLite
 * (node:sqlite) by default. When NOVA_DB_DRIVER=postgres is set, this adapter
 * is loaded lazily via dynamic import so deployments which never use
 * PostgreSQL do not need the driver installed.
 *
 * Enable with:
 *   NOVA_DB_DRIVER=postgres
 *   NOVA_PG_URL=postgres://user:pass@host:5432/nova   (or standard PG* vars)
 *   npm i pg   (in apps/api, only for Postgres deployments)
 *
 * Driver behavior over the unified interface:
 * - Repository SQL uses positional `?`; translatePlaceholders() converts them
 *   to `$1..$n` outside string literals (unit-tested without a server).
 * - insert() appends `RETURNING id` and returns the new row id, so the same
 *   repository SQL serves both dialects.
 * - transaction(fn) checks out a dedicated client and binds every statement
 *   issued inside fn to that client (async-context scoped), so concurrent
 *   requests do not share or steal each other's transaction. Nested
 *   transactions are not supported (a clear error is thrown).
 * - capabilities.fts is false on this driver in this tranche: knowledge search
 *   uses the portable LIKE fallback. The GIN index from migration 3 stays in
 *   place for a future tsvector ranking path.
 *
 * Honest limitations, stated plainly:
 * - No live Postgres server is exercised in CI. The driver is unit-tested
 *   against an injected fake pool (placeholder translation, RETURNING id,
 *   transaction client binding and rollback); a real deployment should run
 *   the test suite against its server once.
 * - LIKE is case-sensitive on Postgres and case-insensitive on SQLite for
 *   ASCII; Arabic text is unaffected by the difference.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { MIGRATIONS } from './migrations.js';
import { DataStore, ExecResult, InsertResult, StoreCapabilities } from './types.js';

export interface PostgresOptions {
  connectionString?: string;
  schema?: string;
}

/** Ledger DDL: identical shape to the SQLite ledger (portable types, explicit ISO timestamps). */
const SCHEMA_MIGRATIONS_DDL =
  'CREATE TABLE IF NOT EXISTS schema_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL);';

/** Minimal pg surface this driver depends on (satisfied by the real pg Pool and by test fakes). */
export interface PgQueryResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

export interface PgClient {
  query: (sql: string, params?: unknown[]) => Promise<PgQueryResult>;
  release: () => void;
}

export interface PgPool {
  query: (sql: string, params?: unknown[]) => Promise<PgQueryResult>;
  connect: () => Promise<PgClient>;
}

/**
 * Translate positional `?` placeholders to Postgres `$n`, skipping string
 * literals (with '' escaping). Repository SQL never places `?` inside
 * literals, but the translator is defensive anyway.
 */
export function translatePlaceholders(sql: string): string {
  let out = '';
  let n = 0;
  let i = 0;
  let inString = false;
  while (i < sql.length) {
    const ch = sql[i];
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '?') {
      n++;
      out += `$${n}`;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** The PostgresStore: DataStore implementation over a pg-style pool. */
export class PostgresStore implements DataStore {
  readonly dialect = 'postgres' as const;
  readonly capabilities: StoreCapabilities = { fts: false };
  private readonly pool: PgPool;
  private readonly txClient = new AsyncLocalStorage<PgClient>();

  constructor(pool: PgPool) {
    this.pool = pool;
  }

  /** Statement target: the transaction's client when inside transaction(), the pool otherwise. */
  private target(): { query: PgPool['query'] } {
    return this.txClient.getStore() ?? this.pool;
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    const r = await this.target().query(translatePlaceholders(sql), params);
    return (r.rows[0] ?? undefined) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const r = await this.target().query(translatePlaceholders(sql), params);
    return r.rows as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<ExecResult> {
    const r = await this.target().query(translatePlaceholders(sql), params);
    return { changes: r.rowCount ?? 0 };
  }

  async insert(sql: string, params: unknown[] = []): Promise<InsertResult> {
    const clean = translatePlaceholders(sql).replace(/;\s*$/, '');
    const r = await this.target().query(`${clean} RETURNING id`, params);
    const id = (r.rows[0] ?? {}) as { id?: number | bigint | string };
    if (id.id === undefined) {
      throw new Error('PostgresStore.insert: the statement did not return a row id (is it an INSERT without an id column?)');
    }
    return { id: Number(id.id) };
  }

  async exec(sql: string): Promise<void> {
    // Multi-statement scripts run through the simple protocol (no params).
    await this.pool.query(sql);
  }

  async transaction<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.txClient.getStore() !== undefined) {
      throw new Error('PostgresStore: nested transactions are not supported');
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let out: T;
      try {
        out = await this.txClient.run(client, fn);
        await client.query('COMMIT');
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* connection already unwound */ }
        throw err;
      }
      return out;
    } finally {
      client.release();
    }
  }
}

/**
 * Open a Postgres pool, apply pending registry migrations in order (each in
 * its own transaction, recorded in the schema_migrations ledger), and return
 * the unified store. The pool is lazily created and left open for the process
 * lifetime; deployments that need explicit shutdown should keep their own
 * reference to the pg pool.
 */
export async function openPostgresStore(options: PostgresOptions = {}): Promise<PostgresStore> {
  // Lazy optional dependency: only loaded when a Postgres deployment asks for it.
  // The specifier is kept in a variable so TypeScript does not try to resolve the
  // optional 'pg' package at compile time (installed only for Postgres deployments).
  const driverModule = 'pg';
  const pgModule = (await import(driverModule)) as {
    Pool: new (cfg: unknown) => PgPool & { end: () => Promise<void> };
  };
  const pool = new pgModule.Pool({
    connectionString: options.connectionString || process.env.NOVA_PG_URL || process.env.DATABASE_URL,
  });
  await applyPostgresMigrations(pool);
  return new PostgresStore(pool);
}

/** Apply every pending migration to a Postgres pool, recording the ledger. */
export async function applyPostgresMigrations(pool: PgPool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(SCHEMA_MIGRATIONS_DDL);
    const appliedRows = (await client.query('SELECT version FROM schema_migrations')).rows as Array<{ version: number | bigint }>;
    const applied = new Set(appliedRows.map((r) => Number(r.version)));
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      await client.query('BEGIN');
      try {
        for (const statement of migration.postgresSql ?? []) {
          await client.query(statement);
        }
        await client.query(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, now())',
          [migration.version, migration.name]
        );
        await client.query('COMMIT');
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch { /* connection already unwound */ }
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
