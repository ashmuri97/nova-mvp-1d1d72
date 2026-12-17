import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DEFAULT_DB_PATH = join(process.cwd(), 'data', 'nova.db');

export function openDatabase(dbPath: string = process.env.NOVA_DB_PATH || DEFAULT_DB_PATH): DatabaseSync {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  migratePhase2(db);
  migratePhase3(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  db.exec(`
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
  `);
}

/** Phase-2 migrations: artifact versioning + full-text knowledge search. */
function migratePhase2(db: DatabaseSync): void {
  // --- artifact versioning ---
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

  // --- FTS5 knowledge index over files + project memory ---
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
}

/** Whether the FTS5 knowledge index is available on this build. */
export function ftsAvailable(db: DatabaseSync): boolean {
  try {
    db.prepare('SELECT 1 FROM knowledge_fts LIMIT 1').get();
    return true;
  } catch {
    return false;
  }
}

/**
 * Phase-3 tranche-2 migrations: cost budgets. Adds a nullable
 * `budget_credits` column to users and projects (null = no budget / unlimited
 * warnings-wise). Soft limits only — the hard limit stays the credit balance.
 */
function migratePhase3(db: DatabaseSync): void {
  const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!userCols.includes('budget_credits')) {
    db.exec('ALTER TABLE users ADD COLUMN budget_credits REAL;');
  }
  const projectCols = (db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!projectCols.includes('budget_credits')) {
    db.exec('ALTER TABLE projects ADD COLUMN budget_credits REAL;');
  }
}
