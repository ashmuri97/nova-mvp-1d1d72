/**
 * PostgreSQL data-layer option (Phase 2).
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
 * The schema below mirrors the SQLite migrations in ../db.ts one-to-one, so
 * either driver can serve the same repository code. The repository layer
 * (auth.ts, routes, orchestrator) is being migrated onto this interface in
 * Phase 3; in Phase 2 the SQLite path remains the default and fully tested
 * implementation, and this module ships the schema + connection factory used
 * by the migration in progress.
 */

export interface PostgresOptions {
  connectionString?: string;
  schema?: string;
}

export const POSTGRES_MIGRATIONS = [
  "CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', credits DOUBLE PRECISION NOT NULL DEFAULT 1000, locale TEXT NOT NULL DEFAULT 'ar', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
  'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());',
  "CREATE TABLE IF NOT EXISTS projects (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);",
  "CREATE TABLE IF NOT EXISTS conversations (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id); CREATE INDEX IF NOT EXISTS idx_conv_project ON conversations(project_id);",
  "CREATE TABLE IF NOT EXISTS messages (id BIGSERIAL PRIMARY KEY, conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('user','assistant','system')), content TEXT NOT NULL, model TEXT, provider TEXT, task_kind TEXT, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, latency_ms INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);",
  "CREATE TABLE IF NOT EXISTS project_memory (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('decision','requirement','preference','fact','issue')), key TEXT NOT NULL, value TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(project_id, kind, key));",
  "CREATE TABLE IF NOT EXISTS files (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL, size BIGINT NOT NULL, content_text TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
  "CREATE TABLE IF NOT EXISTS artifacts (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, conversation_id BIGINT REFERENCES conversations(id) ON DELETE SET NULL, kind TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE TABLE IF NOT EXISTS artifact_versions (id BIGSERIAL PRIMARY KEY, artifact_id BIGINT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, version INTEGER NOT NULL, content TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_by BIGINT REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(artifact_id, version));",
  'CREATE TABLE IF NOT EXISTS usage_events (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL, model TEXT NOT NULL, task_kind TEXT NOT NULL, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events(user_id);',
  "CREATE TABLE IF NOT EXISTS audit_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE SET NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
  "CREATE INDEX IF NOT EXISTS idx_files_fts ON files USING gin (to_tsvector('simple', content_text));",
  // Phase 3, tranche 2: cost budgets (nullable soft limits; SQLite adds them via ALTER in ../db.ts)
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS budget_credits DOUBLE PRECISION;',
  'ALTER TABLE projects ADD COLUMN IF NOT EXISTS budget_credits DOUBLE PRECISION;',
];

/**
 * Open a Postgres pool and run the migrations.
 * Returns the pg Pool; the caller owns closing it.
 */
export async function openPostgres(options: PostgresOptions = {}): Promise<unknown> {
  // Lazy optional dependency: only loaded when a Postgres deployment asks for it.
  // The specifier is kept in a variable so TypeScript does not try to resolve the
  // optional 'pg' package at compile time (installed only for Postgres deployments).
  const driverModule = 'pg';
  const pgModule = (await import(driverModule)) as {
    Pool: new (cfg: unknown) => {
      connect: () => Promise<{ query: (sql: string) => Promise<unknown>; release: () => void }>;
    };
  };
  const pool = new pgModule.Pool({
    connectionString: options.connectionString || process.env.NOVA_PG_URL || process.env.DATABASE_URL,
  });
  const client = await pool.connect();
  try {
    for (const migration of POSTGRES_MIGRATIONS) {
      await client.query(migration);
    }
  } finally {
    client.release();
  }
  return pool;
}
