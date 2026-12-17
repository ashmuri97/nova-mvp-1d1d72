import { DatabaseSync } from 'node:sqlite';
import { HttpError } from '../router.js';

export interface ArtifactRow {
  id: number;
  project_id: number | null;
  conversation_id: number | null;
  kind: string;
  name: string;
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
}

/** Create an artifact (version 1) from a chat message. */
export function createArtifactFromMessage(
  db: DatabaseSync,
  userId: number,
  messageId: number,
  name: string,
  kind: string
): ArtifactRow {
  const msg = db
    .prepare(
      'SELECT m.id, m.content, m.role, c.user_id, c.project_id, c.id AS conv_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?'
    )
    .get(messageId) as { id: number; content: string; role: string; user_id: number; project_id: number | null; conv_id: number } | undefined;
  if (!msg || msg.user_id !== userId) throw new HttpError(404, 'Message not found');
  if (!msg.content.trim()) throw new HttpError(400, 'Message content is empty');

  const cleanName = name.trim() || ('artifact-' + messageId);
  const validKind = ['document', 'markdown', 'data', 'code'].includes(kind) ? kind : 'document';
  const res = db
    .prepare('INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, ?, ?, ?, ?, 1)')
    .run(msg.project_id, msg.conv_id, validKind, cleanName, msg.content);
  const id = Number(res.lastInsertRowid);
  db.prepare('INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)')
    .run(id, msg.content, 'initial version from chat', userId);
  db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)').run(
    userId, 'artifact.create', 'artifact ' + id + ' from message ' + messageId
  );
  return getArtifact(db, userId, id);
}

export function listArtifacts(db: DatabaseSync, projectId: number): ArtifactRow[] {
  return db
    .prepare('SELECT * FROM artifacts WHERE project_id = ? ORDER BY updated_at DESC')
    .all(projectId) as unknown as ArtifactRow[];
}

/** Ownership: via the owning project or the owning conversation. */
export function getArtifactOwned(db: DatabaseSync, userId: number, artifactId: number): ArtifactRow {
  const artifact = db
    .prepare(
      'SELECT a.* FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN conversations c ON c.id = a.conversation_id WHERE a.id = ? AND (p.user_id = ? OR c.user_id = ?)'
    )
    .get(artifactId, userId, userId) as ArtifactRow | undefined;
  if (!artifact) throw new HttpError(404, 'Artifact not found');
  return artifact;
}

export function getArtifact(db: DatabaseSync, userId: number, artifactId: number): ArtifactRow {
  const artifact = getArtifactOwned(db, userId, artifactId);
  const versions = db
    .prepare('SELECT id, artifact_id, version, note, created_by, created_at, length(content) AS size FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC')
    .all(artifact.id);
  return { ...artifact, versions } as unknown as ArtifactRow;
}

/** Add a new version of an artifact and update the head content. */
export function addArtifactVersion(
  db: DatabaseSync,
  userId: number,
  artifactId: number,
  content: string,
  note: string
): ArtifactRow {
  const artifact = getArtifactOwned(db, userId, artifactId);
  const clean = (content ?? '').trim();
  if (!clean) throw new HttpError(400, 'Content is required');
  const nextVersion = artifact.version + 1;
  db.prepare('INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(artifact.id, nextVersion, clean, (note ?? '').trim(), userId);
  db.prepare("UPDATE artifacts SET content = ?, version = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
    .run(clean, nextVersion, artifact.id);
  db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)').run(
    userId, 'artifact.version', 'artifact ' + artifact.id + ' version ' + nextVersion
  );
  return getArtifact(db, userId, artifactId);
}

export function getVersionContent(db: DatabaseSync, userId: number, artifactId: number, version?: number): { artifact: ArtifactRow; content: string } {
  const artifact = getArtifactOwned(db, userId, artifactId);
  if (version === undefined || version === artifact.version) {
    return { artifact, content: artifact.content };
  }
  const row = db
    .prepare('SELECT content FROM artifact_versions WHERE artifact_id = ? AND version = ?')
    .get(artifact.id, version) as { content: string } | undefined;
  if (!row) throw new HttpError(404, 'Version not found');
  return { artifact, content: row.content };
}

export function deleteArtifact(db: DatabaseSync, userId: number, artifactId: number): void {
  const artifact = getArtifactOwned(db, userId, artifactId);
  db.prepare('DELETE FROM artifacts WHERE id = ?').run(artifact.id);
  db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)').run(
    userId, 'artifact.delete', 'artifact ' + artifact.id
  );
}
