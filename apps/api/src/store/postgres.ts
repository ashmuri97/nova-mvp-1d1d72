/**
 * PostgreSQL data-layer option (Phase 4: repository unification, schema side).
 *
 * The platform ships with zero runtime dependencies and uses SQLite
 * (node:sqlite) by default. When NOVA_DB_DRIVER=postgres is set, this
 * adapter is loaded lazily via dynamic import so deployments which never
 * use PostgreSQL do not need the driver installed.
 *
 * Enable with:
 *   NOVA_DB_DRIVER=postgres
 *   NOVA_PG_URL=postgres://user:pass@host:5432/nova   (or standard PG* vars)
 *   npm i pg   (in apps/api, only for Postgres deployments)
 *
 * Phase-4 status, honestly stated:
 * - The schema is fully versioned through the same migration registry as
 *   SQLite (./migrations.ts), recorded in the same schema_migrations ledger
 *   and applied in order by openPostgres below.
 * - Repository code now targets the dialect-neutral DataStore interface
 *   (./types.ts) with portable SQL, so the remaining step to serve Postgres
 *   traffic is the async PostgresStore driver (a follow-up tranche: the pg
 *   client is async while the current request path is synchronous).
 * - No live Postgres server is exercised in CI; this module is compiled and
 *   reviewed but not integration-tested here.
 */

import { MIGRATIONS } from './migrations.js';

export interface PostgresOptions {
  connectionString?: string;
  schema?: string;
}

/** Ledger DDL: identical shape to the SQLite ledger (portable types, explicit ISO timestamps). */
const SCHEMA_MIGRATIONS_DDL =
  'CREATE TABLE IF NOT EXISTS schema_migrations (version BIGINT PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL);';

/**
 * Open a Postgres pool and apply pending registry migrations in order,
 * recording each applied version in the schema_migrations ledger.
 * Returns the pg Pool; the caller owns closing it.
 */
export async function openPostgres(options: PostgresOptions = {}): Promise<unknown> {
  // Lazy optional dependency: only loaded when a Postgres deployment asks for it.
  // The specifier is kept in a variable so TypeScript does not try to resolve the
  // optional 'pg' package at compile time (installed only for Postgres deployments).
  const driverModule = 'pg';
  const pgModule = (await import(driverModule)) as {
    Pool: new (cfg: unknown) => {
      connect: () => Promise<{
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
        release: () => void;
      }>;
    };
  };
  const pool = new pgModule.Pool({
    connectionString: options.connectionString || process.env.NOVA_PG_URL || process.env.DATABASE_URL,
  });
  const client = await pool.connect();
  try {
    await client.query(SCHEMA_MIGRATIONS_DDL);
    const appliedRows = (await client.query('SELECT version FROM schema_migrations')).rows as Array<{ version: number }>;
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
  return pool;
}
