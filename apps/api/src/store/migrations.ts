import { DatabaseSync } from 'node:sqlite';
import { DataStore, MigrationInfo, MigrationStatus } from './types.js';

/**
 * Real, versioned schema migrations (Phase 4, repository unification).
 *
 * One ordered registry is the single source of truth for both dialects. Every
 * migration carries a monotonically increasing version, a name, SQLite SQL
 * (plus optional procedural guards) and PostgreSQL SQL. Applied versions are
 * recorded in a `schema_migrations` ledger per database, and only pending
 * migrations run at open time, each inside its own transaction.
 *
 * Convergence for pre-ledger databases: migrations 1-4 are the schema that
 * shipped in Phases 1-3, written idempotently (IF NOT EXISTS plus explicit
 * column-exists guards). An existing database from an earlier NOVA release
 * therefore converges safely: statements re-run as no-ops and the ledger
 * back-fills, without touching any data.
 */

export interface MigrationDefinition {
  version: number;
  name: string;
  /** SQLite: raw SQL statements executed in order. */
  sqliteSql?: string[];
  /** SQLite: procedural steps that need guards or fallbacks (ALTER guards, FTS probe). */
  sqliteProcedural?: (db: DatabaseSync) => void;
  /** PostgreSQL: raw SQL statements executed in order. */
  postgresSql?: string[];
}

export const MIGRATIONS: MigrationDefinition[] = [
  {
    version: 1,
    name: 'base-schema',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        credits REAL NOT NULL DEFAULT 1000,
        locale TEXT NOT NULL DEFAULT 'ar',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);

      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id);
      CREATE INDEX IF NOT EXISTS idx_conv_project ON conversations(project_id);

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
        content TEXT NOT NULL,
        model TEXT,
        provider TEXT,
        task_kind TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cost_credits REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);

      CREATE TABLE IF NOT EXISTS project_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('decision','requirement','preference','fact','issue')),
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(project_id, kind, key)
      );

      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        task_kind TEXT NOT NULL,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cost_credits REAL NOT NULL DEFAULT 0,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events(user_id);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', credits DOUBLE PRECISION NOT NULL DEFAULT 1000, locale TEXT NOT NULL DEFAULT 'ar', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
      'CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());',
      "CREATE TABLE IF NOT EXISTS projects (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_projects_user ON projects(user_id);",
      "CREATE TABLE IF NOT EXISTS conversations (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_conv_user ON conversations(user_id); CREATE INDEX IF NOT EXISTS idx_conv_project ON conversations(project_id);",
      "CREATE TABLE IF NOT EXISTS messages (id BIGSERIAL PRIMARY KEY, conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, role TEXT NOT NULL CHECK (role IN ('user','assistant','system')), content TEXT NOT NULL, model TEXT, provider TEXT, task_kind TEXT, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, latency_ms INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);",
      "CREATE TABLE IF NOT EXISTS project_memory (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('decision','requirement','preference','fact','issue')), key TEXT NOT NULL, value TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(project_id, kind, key));",
      "CREATE TABLE IF NOT EXISTS files (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL, size BIGINT NOT NULL, content_text TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
      "CREATE TABLE IF NOT EXISTS artifacts (id BIGSERIAL PRIMARY KEY, project_id BIGINT REFERENCES projects(id) ON DELETE CASCADE, conversation_id BIGINT REFERENCES conversations(id) ON DELETE SET NULL, kind TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());",
      "CREATE TABLE IF NOT EXISTS usage_events (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL, model TEXT NOT NULL, task_kind TEXT NOT NULL, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_events(user_id);",
      "CREATE TABLE IF NOT EXISTS audit_log (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE SET NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
    ],
  },
  {
    version: 2,
    name: 'artifact-versioning',
    // SQLite cannot ADD COLUMN IF NOT EXISTS: guard on PRAGMA table_info.
    sqliteProcedural: (db: DatabaseSync) => {
      const artifactCols = (db.prepare('PRAGMA table_info(artifacts)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!artifactCols.includes('version')) {
        db.exec('ALTER TABLE artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;');
      }
      if (!artifactCols.includes('updated_at')) {
        db.exec("ALTER TABLE artifacts ADD COLUMN updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'));");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS artifact_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          artifact_id INTEGER NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          content TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          UNIQUE(artifact_id, version)
        );
        CREATE INDEX IF NOT EXISTS idx_artifact_versions ON artifact_versions(artifact_id);
      `);
    },
    postgresSql: [
      'CREATE TABLE IF NOT EXISTS artifact_versions (id BIGSERIAL PRIMARY KEY, artifact_id BIGINT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, version INTEGER NOT NULL, content TEXT NOT NULL, note TEXT NOT NULL DEFAULT \'\', created_by BIGINT REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(artifact_id, version));',
    ],
  },
  {
    version: 3,
    name: 'knowledge-fts',
    // FTS5 is optional at build level: creation failures degrade the platform
    // to the LIKE search fallback instead of failing startup.
    sqliteProcedural: (db: DatabaseSync) => {
      let fts = false;
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
            kind UNINDEXED,
            ref_id UNINDEXED,
            project_id UNINDEXED,
            title,
            content
          );
        `);
        fts = true;
      } catch {
        fts = false; // FTS5 unavailable: search falls back to LIKE (see search.ts)
      }

      if (fts) {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS files_fts_ai AFTER INSERT ON files BEGIN
            INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
            VALUES ('file', new.id, new.project_id, new.name, new.content_text);
          END;
          CREATE TRIGGER IF NOT EXISTS files_fts_ad AFTER DELETE ON files BEGIN
            DELETE FROM knowledge_fts WHERE kind = 'file' AND ref_id = old.id;
          END;
          CREATE TRIGGER IF NOT EXISTS files_fts_au AFTER UPDATE ON files BEGIN
            DELETE FROM knowledge_fts WHERE kind = 'file' AND ref_id = old.id;
            INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
            VALUES ('file', new.id, new.project_id, new.name, new.content_text);
          END;
          CREATE TRIGGER IF NOT EXISTS memory_fts_ai AFTER INSERT ON project_memory BEGIN
            INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
            VALUES ('memory', new.id, new.project_id, new.kind || ': ' || new.key, new.value);
          END;
          CREATE TRIGGER IF NOT EXISTS memory_fts_ad AFTER DELETE ON project_memory BEGIN
            DELETE FROM knowledge_fts WHERE kind = 'memory' AND ref_id = old.id;
          END;
          CREATE TRIGGER IF NOT EXISTS memory_fts_au AFTER UPDATE ON project_memory BEGIN
            DELETE FROM knowledge_fts WHERE kind = 'memory' AND ref_id = old.id;
            INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
            VALUES ('memory', new.id, new.project_id, new.kind || ': ' || new.key, new.value);
          END;
        `);
        // backfill existing rows (idempotent)
        db.exec(`
          INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
          SELECT 'file', f.id, f.project_id, f.name, f.content_text FROM files f
          WHERE NOT EXISTS (SELECT 1 FROM knowledge_fts k WHERE k.kind = 'file' AND k.ref_id = f.id);
          INSERT INTO knowledge_fts(kind, ref_id, project_id, title, content)
          SELECT 'memory', m.id, m.project_id, m.kind || ': ' || m.key, m.value FROM project_memory m
          WHERE NOT EXISTS (SELECT 1 FROM knowledge_fts k WHERE k.kind = 'memory' AND k.ref_id = m.id);
        `);
      }
    },
    // Postgres full-text: GIN index over files, consulted by the search layer
    // once the PostgresStore driver ships (LIKE fallback is used until then).
    postgresSql: [
      "CREATE INDEX IF NOT EXISTS idx_files_fts ON files USING gin (to_tsvector('simple', content_text));",
    ],
  },
  {
    version: 4,
    name: 'cost-budgets',
    sqliteProcedural: (db: DatabaseSync) => {
      const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!userCols.includes('budget_credits')) {
        db.exec('ALTER TABLE users ADD COLUMN budget_credits REAL;');
      }
      const projectCols = (db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!projectCols.includes('budget_credits')) {
        db.exec('ALTER TABLE projects ADD COLUMN budget_credits REAL;');
      }
    },
    postgresSql: [
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS budget_credits DOUBLE PRECISION;',
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS budget_credits DOUBLE PRECISION;',
    ],
  },
  {
    version: 5,
    name: 'branding-kit',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS branding_kits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL DEFAULT '',
        colors TEXT NOT NULL DEFAULT '[]',
        fonts TEXT NOT NULL DEFAULT '[]',
        tone TEXT NOT NULL DEFAULT '',
        assets TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_branding_project ON branding_kits(project_id);
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS branding_kits (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL DEFAULT '', colors TEXT NOT NULL DEFAULT '[]', fonts TEXT NOT NULL DEFAULT '[]', tone TEXT NOT NULL DEFAULT '', assets TEXT NOT NULL DEFAULT '[]', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_branding_project ON branding_kits(project_id);",
    ],
  },
  {
    // Development Studio tranche 5: git-style snapshot history. Commits carry
    // real git object hashes (blob/tree/commit, sha1 of git's exact object
    // format), so an export zips a genuine .git repository. Blobs are the
    // files' extracted text (the layer analysis/tests/review work on), deduped
    // by content hash. History is linear: one parent, single branch.
    version: 6,
    name: 'git-snapshots',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS project_commits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        parent_id INTEGER REFERENCES project_commits(id) ON DELETE SET NULL,
        tree_sha TEXT NOT NULL,
        git_sha TEXT NOT NULL UNIQUE,
        author_name TEXT NOT NULL,
        author_email TEXT NOT NULL,
        files_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_commits_project ON project_commits(project_id);
      CREATE TABLE IF NOT EXISTS commit_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commit_id INTEGER NOT NULL REFERENCES project_commits(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mime TEXT NOT NULL DEFAULT '',
        blob_hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        UNIQUE(commit_id, name)
      );
      CREATE INDEX IF NOT EXISTS idx_commit_files_commit ON commit_files(commit_id);
      CREATE TABLE IF NOT EXISTS commit_blobs (
        hash TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        content TEXT NOT NULL
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS project_commits (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, message TEXT NOT NULL, parent_id BIGINT REFERENCES project_commits(id) ON DELETE SET NULL, tree_sha TEXT NOT NULL, git_sha TEXT NOT NULL UNIQUE, author_name TEXT NOT NULL, author_email TEXT NOT NULL, files_count INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_commits_project ON project_commits(project_id);",
      "CREATE TABLE IF NOT EXISTS commit_files (id BIGSERIAL PRIMARY KEY, commit_id BIGINT NOT NULL REFERENCES project_commits(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL DEFAULT '', blob_hash TEXT NOT NULL, size BIGINT NOT NULL, UNIQUE(commit_id, name)); CREATE INDEX IF NOT EXISTS idx_commit_files_commit ON commit_files(commit_id);",
      "CREATE TABLE IF NOT EXISTS commit_blobs (hash TEXT PRIMARY KEY, size BIGINT NOT NULL, content TEXT NOT NULL);",
    ],
  },
  {
    // Agents & Automation tranche 1: the agent runtime. An agent is a stored
    // definition (goal + tool whitelist + hard step/credit budgets + an
    // approval gate flag); a run executes synchronously and every step —
    // ok, failed or invalid — is recorded as-is. Tools are the project's
    // real services, accounted under their own task kinds.
    version: 7,
    name: 'agent-runtime',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS agents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        goal TEXT NOT NULL,
        tools TEXT NOT NULL DEFAULT '[]',
        max_steps INTEGER NOT NULL,
        max_credits REAL NOT NULL,
        require_approval INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);
      CREATE TABLE IF NOT EXISTS agent_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        final TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        steps_done INTEGER NOT NULL DEFAULT 0,
        credits_spent REAL NOT NULL DEFAULT 0,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id);
      CREATE TABLE IF NOT EXISTS agent_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        tool TEXT NOT NULL,
        status TEXT NOT NULL,
        request TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        cost_credits REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, idx)
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS agents (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, goal TEXT NOT NULL, tools TEXT NOT NULL DEFAULT '[]', max_steps INTEGER NOT NULL, max_credits DOUBLE PRECISION NOT NULL, require_approval INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);",
      "CREATE TABLE IF NOT EXISTS agent_runs (id BIGSERIAL PRIMARY KEY, agent_id BIGINT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, status TEXT NOT NULL, final TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', steps_done INTEGER NOT NULL DEFAULT 0, credits_spent DOUBLE PRECISION NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ); CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id);",
      "CREATE TABLE IF NOT EXISTS agent_steps (id BIGSERIAL PRIMARY KEY, run_id BIGINT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE, idx INTEGER NOT NULL, tool TEXT NOT NULL, status TEXT NOT NULL, request TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(run_id, idx));",
    ],
  },
  // Phase 6, tranche 2 — the workflow builder: a workflow is a stored,
  // user-authored SEQUENCE of tool steps (no model decides the control flow),
  // and a run executes that sequence deterministically against the project's
  // real capped services with an enforced credit budget, an approval gate,
  // and a first-failure-stops policy recorded as-is. Chat steps in a workflow
  // are accounted under their own task kind ("workflow_chat").
  {
    version: 8,
    name: 'workflow-builder',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS workflows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]',
        max_credits REAL NOT NULL,
        require_approval INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_id);
      CREATE TABLE IF NOT EXISTS workflow_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        steps_done INTEGER NOT NULL DEFAULT 0,
        credits_spent REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id);
      CREATE TABLE IF NOT EXISTS workflow_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        tool TEXT NOT NULL,
        status TEXT NOT NULL,
        request TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        cost_credits REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, idx)
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS workflows (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', steps TEXT NOT NULL DEFAULT '[]', max_credits DOUBLE PRECISION NOT NULL, require_approval INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_workflows_project ON workflows(project_id);",
      "CREATE TABLE IF NOT EXISTS workflow_runs (id BIGSERIAL PRIMARY KEY, workflow_id BIGINT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', steps_done INTEGER NOT NULL DEFAULT 0, credits_spent DOUBLE PRECISION NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ); CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id);",
      "CREATE TABLE IF NOT EXISTS workflow_steps (id BIGSERIAL PRIMARY KEY, run_id BIGINT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE, idx INTEGER NOT NULL, tool TEXT NOT NULL, status TEXT NOT NULL, request TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', cost_credits DOUBLE PRECISION NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(run_id, idx));",
    ],
  },
  // Phase 6, tranche 3 — triggers: a trigger binds an internal project event
  // (file upload, commit, analysis/tests/review completion) to a workflow,
  // so the workflow runs automatically when the event happens — synchronously
  // inside the request that caused the event. The run records what fired it
  // (workflow_runs.triggered_by), the workflow's approval gate and budgets
  // apply unchanged, and dispatch never fails the triggering request.
  {
    version: 9,
    name: 'workflow-triggers',
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS triggers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        event TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(workflow_id, event)
      );
      CREATE INDEX IF NOT EXISTS idx_triggers_project ON triggers(project_id);
      `,
    ],
    // SQLite has no "ADD COLUMN IF NOT EXISTS": the ALTER is guarded by a
    // PRAGMA check so a re-run (pre-ledger convergence) is a true no-op.
    sqliteProcedural: (db: DatabaseSync) => {
      const cols = db.prepare('PRAGMA table_info(workflow_runs)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'triggered_by')) {
        db.exec('ALTER TABLE workflow_runs ADD COLUMN triggered_by TEXT');
      }
    },
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS triggers (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workflow_id BIGINT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, event TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(workflow_id, event)); CREATE INDEX IF NOT EXISTS idx_triggers_project ON triggers(project_id);",
      "ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS triggered_by TEXT;",
    ],
  },
  {
    version: 10,
    name: 'workflow-schedules',
    // Scheduled tasks (Phase 6, tranche 4): a fixed-interval binding between
    // a project and one of its workflows. One schedule per workflow
    // (UNIQUE(workflow_id)); the interval bounds are enforced by CHECK so
    // even a hand-written row stays honest. The sweep reads next_run_at, so
    // it carries its own index.
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        interval_minutes INTEGER NOT NULL CHECK (interval_minutes >= 5 AND interval_minutes <= 10080),
        last_run_at TEXT,
        next_run_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(workflow_id)
      );
      CREATE INDEX IF NOT EXISTS idx_schedules_next_run ON schedules(next_run_at);
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS schedules (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, workflow_id BIGINT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, interval_minutes INTEGER NOT NULL CHECK (interval_minutes >= 5 AND interval_minutes <= 10080), last_run_at TIMESTAMPTZ, next_run_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(workflow_id)); CREATE INDEX IF NOT EXISTS idx_schedules_next_run ON schedules(next_run_at);",
    ],
  },
  {
    version: 11,
    name: 'integrations-hub',
    // Integrations hub (Phase 6, tranche 5): one OAuth connection per
    // user+provider. The state binds a callback to the user who started
    // the flow and is single-use (cleared on completion or failure);
    // tokens are stored as-is (documented honestly: no encryption at
    // rest, no refresh in this MVP). state must be unique-able across
    // NULLs (SQLite and Postgres both allow repeated NULLs in UNIQUE).
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS integrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        state TEXT,
        redirect_uri TEXT NOT NULL,
        access_token TEXT,
        refresh_token TEXT,
        scopes TEXT NOT NULL,
        connected_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(user_id, provider_id)
      );
      CREATE INDEX IF NOT EXISTS idx_integrations_state ON integrations(state);
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS integrations (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider_id TEXT NOT NULL, status TEXT NOT NULL, state TEXT, redirect_uri TEXT NOT NULL, access_token TEXT, refresh_token TEXT, scopes TEXT NOT NULL, connected_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(user_id, provider_id)); CREATE INDEX IF NOT EXISTS idx_integrations_state ON integrations(state);",
    ],
  },
  {
    version: 12,
    name: 'mfa-totp',
    // Multi-factor authentication (Phase 7, tranche 3): a per-user TOTP
    // secret (base32, authenticator-compatible) plus the last accepted
    // timestep so a used code cannot be replayed within its drift window.
    // Login for an MFA-enabled user never creates a session directly: it
    // issues a short-lived, attempt-capped, single-use challenge row.
    // Idempotent like migrations 1-4: a pre-ledger database re-converges
    // without touching data (ALTER guards + IF NOT EXISTS).
    sqliteProcedural: (db: DatabaseSync) => {
      const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
      if (!userCols.includes('mfa_secret')) {
        db.exec('ALTER TABLE users ADD COLUMN mfa_secret TEXT;');
      }
      if (!userCols.includes('mfa_last_timestep')) {
        db.exec('ALTER TABLE users ADD COLUMN mfa_last_timestep INTEGER;');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS mfa_challenges (
          token TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);
      `);
    },
    postgresSql: [
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret TEXT;',
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_timestep BIGINT;',
      "CREATE TABLE IF NOT EXISTS mfa_challenges (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);",
    ],
  },
  {
    version: 13,
    name: 'rbac-teams',
    // Teams (Phase 7, tranche 4): teams, team_members (owner/member) and
    // project_shares — the owner of a project can share it read-only with a
    // team they belong to. A team is NOT an organization and owns nothing;
    // projects stay user-owned. Pure CREATE IF NOT EXISTS (no ALTERs), so a
    // pre-ledger database converges untouched like migrations 1-4 and 12.
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS teams (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS team_members (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (team_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS project_shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (project_id, team_id)
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS teams (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
      "CREATE TABLE IF NOT EXISTS team_members (id BIGSERIAL PRIMARY KEY, team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'member', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (team_id, user_id));",
      "CREATE TABLE IF NOT EXISTS project_shares (id BIGSERIAL PRIMARY KEY, project_id BIGINT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, team_id BIGINT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, created_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (project_id, team_id));",
    ],
  },
  {
    version: 14,
    name: 'billing-plans',
    // Billing (Phase 7, tranche 5): the credit ledger, the plan registry and
    // per-user subscriptions. Plans are SEEDED reference data (free / pro,
    // inserted idempotently on both dialects) — the balance itself and its
    // enforcement (users.credits, usage_events) already existed since
    // migration 1 and are untouched. Pure CREATE IF NOT EXISTS + idempotent
    // seeds (no ALTERs), so a pre-ledger database converges untouched like
    // migrations 1-4, 12 and 13.
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        monthly_credits REAL NOT NULL,
        price_display TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS plan_subscriptions (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        plan_id INTEGER NOT NULL REFERENCES plans(id),
        renewed_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE TABLE IF NOT EXISTS credit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        delta REAL NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        actor_id INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS idx_credit_events_user ON credit_events(user_id);

      INSERT OR IGNORE INTO plans (name, monthly_credits, price_display)
        VALUES ('free', 1000, '0'), ('pro', 10000, '10 USD / month');
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS plans (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, monthly_credits DOUBLE PRECISION NOT NULL, price_display TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
      'CREATE TABLE IF NOT EXISTS plan_subscriptions (user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, plan_id BIGINT NOT NULL REFERENCES plans(id), renewed_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());',
      "CREATE TABLE IF NOT EXISTS credit_events (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, delta DOUBLE PRECISION NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', actor_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX IF NOT EXISTS idx_credit_events_user ON credit_events(user_id);",
      "INSERT INTO plans (name, monthly_credits, price_display) VALUES ('free', 1000, '0'), ('pro', 10000, '10 USD / month') ON CONFLICT (name) DO NOTHING;",
    ],
  },
  {
    version: 15,
    name: 'backups',
    // Backups (Phase 7, tranche 6): the history of backup attempts — manual
    // (an audited admin action) or scheduled (the opt-in in-process timer).
    // The dump FILES live on the filesystem (NOVA_BACKUP_DIR), never in the
    // database: this table is only the index, and it is deliberately excluded
    // from dumps themselves (restoring a snapshot does not resurrect stale
    // backup history). Pure CREATE IF NOT EXISTS, no ALTERs — like every
    // migration since 12, a pre-existing database converges untouched.
    sqliteSql: [
      `
      CREATE TABLE IF NOT EXISTS backups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK (kind IN ('manual', 'scheduled')),
        status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
        file_name TEXT NOT NULL DEFAULT '',
        tables_count INTEGER NOT NULL DEFAULT 0,
        rows_count INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        actor_id INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      `,
    ],
    postgresSql: [
      "CREATE TABLE IF NOT EXISTS backups (id BIGSERIAL PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('manual', 'scheduled')), status TEXT NOT NULL CHECK (status IN ('completed', 'failed')), file_name TEXT NOT NULL DEFAULT '', tables_count BIGINT NOT NULL DEFAULT 0, rows_count BIGINT NOT NULL DEFAULT 0, bytes BIGINT NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', actor_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());",
    ],
  },
  {
    version: 16,
    name: 'schedule-enabled-flag',
    // Schedule pause (Phase 9, tranche 4): an explicit enabled flag so a
    // schedule can be suspended WITHOUT deleting it. Semantics: disabled is
    // downtime, not deletion — the sweep never sees a disabled schedule (it
    // is not due and does not advance) and next_run_at is kept, so windows
    // that pass while disabled are skipped exactly like server downtime
    // (the no-catch-up policy) and the first tick after re-enabling fires
    // it once if overdue. SQLite has no ADD COLUMN IF NOT EXISTS: like
    // migration 9, the ALTER is guarded by a PRAGMA check so a re-run is a
    // true no-op. Pre-existing rows converge to enabled = 1 (the DEFAULT).
    sqliteSql: [],
    sqliteProcedural: (db: DatabaseSync) => {
      const cols = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'enabled')) {
        db.exec('ALTER TABLE schedules ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
      }
    },
    postgresSql: [
      'ALTER TABLE schedules ADD COLUMN IF NOT EXISTS enabled INTEGER NOT NULL DEFAULT 1;',
    ],
  },
];

export const LATEST_MIGRATION_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1].version;

/** Whether the FTS5 knowledge index is available on this SQLite build. */
export function ftsProbe(db: DatabaseSync): boolean {
  try {
    db.prepare('SELECT 1 FROM knowledge_fts LIMIT 1').get();
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply every pending migration to a SQLite database, each inside its own
 * transaction, recording applied versions in the schema_migrations ledger.
 * Safe to call on every open: already-applied versions are skipped.
 */
export function applyMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => r.version)
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN');
    try {
      for (const sql of migration.sqliteSql ?? []) db.exec(sql);
      migration.sqliteProcedural?.(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* connection already unwound */ }
      throw err;
    }
  }
}

/**
 * Ledger + drift report against the shared registry, via the unified store
 * interface so the same function serves both drivers and /api/health.
 * Async since the PostgresStore tranche (the interface is async).
 */
export async function migrationStatus(store: DataStore): Promise<MigrationStatus> {
  // Portable ledger DDL (no dialect-specific defaults; timestamps are written
  // explicitly as ISO-8601 strings), so the same statement serves both drivers.
  await store.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const appliedRows = await store.all<{ version: number; name: string; applied_at: string }>(
    'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC'
  );
  const appliedVersions = new Set(appliedRows.map((r) => r.version));
  const applied: MigrationInfo[] = appliedRows.map((r) => ({ version: r.version, name: r.name, appliedAt: r.applied_at }));
  const pending: MigrationInfo[] = MIGRATIONS
    .filter((m) => !appliedVersions.has(m.version))
    .map((m) => ({ version: m.version, name: m.name }));
  return {
    driver: store.dialect,
    applied,
    pending,
    latest: LATEST_MIGRATION_VERSION,
    upToDate: pending.length === 0,
  };
}
