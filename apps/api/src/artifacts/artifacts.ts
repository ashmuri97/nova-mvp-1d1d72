import { DataStore } from '../store/types.js';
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
export async function createArtifactFromMessage(
  db: DataStore,
  userId: number,
  messageId: number,
  name: string,
  kind: string
): Promise<ArtifactRow> {
  const msg = await db.get<{ id: number; content: string; role: string; user_id: number; project_id: number | null; conv_id: number }>(
    'SELECT m.id, m.content, m.role, c.user_id, c.project_id, c.id AS conv_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.id = ?',
    [messageId]
  );
  if (!msg || msg.user_id !== userId) throw new HttpError(404, 'Message not found');
  if (!msg.content.trim()) throw new HttpError(400, 'Message content is empty');

  const cleanName = name.trim() || ('artifact-' + messageId);
  const validKind = ['document', 'markdown', 'data', 'code'].includes(kind) ? kind : 'document';
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, ?, ?, ?, ?, 1)',
    [msg.project_id, msg.conv_id, validKind, cleanName, msg.content]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, msg.content, 'initial version from chat', userId]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'artifact.create', 'artifact ' + res.id + ' from message ' + messageId,
  ]);
  return getArtifact(db, userId, res.id);
}

export async function listArtifacts(db: DataStore, projectId: number): Promise<ArtifactRow[]> {
  return db.all<ArtifactRow>('SELECT * FROM artifacts WHERE project_id = ? ORDER BY updated_at DESC', [projectId]);
}

/** Ownership: via the owning project or the owning conversation. */
export async function getArtifactOwned(db: DataStore, userId: number, artifactId: number): Promise<ArtifactRow> {
  const artifact = await db.get<ArtifactRow>(
    'SELECT a.* FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN conversations c ON c.id = a.conversation_id WHERE a.id = ? AND (p.user_id = ? OR c.user_id = ?)',
    [artifactId, userId, userId]
  );
  if (!artifact) throw new HttpError(404, 'Artifact not found');
  return artifact;
}

export async function getArtifact(db: DataStore, userId: number, artifactId: number): Promise<ArtifactRow> {
  const artifact = await getArtifactOwned(db, userId, artifactId);
  const versions = await db.all(
    'SELECT id, artifact_id, version, note, created_by, created_at, length(content) AS size FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC',
    [artifact.id]
  );
  return { ...artifact, versions } as unknown as ArtifactRow;
}

/** Add a new version of an artifact and update the head content. */
export async function addArtifactVersion(
  db: DataStore,
  userId: number,
  artifactId: number,
  content: string,
  note: string
): Promise<ArtifactRow> {
  const artifact = await getArtifactOwned(db, userId, artifactId);
  const clean = (content ?? '').trim();
  if (!clean) throw new HttpError(400, 'Content is required');
  const nextVersion = artifact.version + 1;
  await db.run('INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, ?, ?, ?, ?)', [
    artifact.id, nextVersion, clean, (note ?? '').trim(), userId,
  ]);
  // Explicit ISO-8601 timestamp keeps the SQL portable across drivers.
  await db.run('UPDATE artifacts SET content = ?, version = ?, updated_at = ? WHERE id = ?', [
    clean, nextVersion, new Date().toISOString(), artifact.id,
  ]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'artifact.version', 'artifact ' + artifact.id + ' version ' + nextVersion,
  ]);
  return getArtifact(db, userId, artifactId);
}

export async function getVersionContent(db: DataStore, userId: number, artifactId: number, version?: number): Promise<{ artifact: ArtifactRow; content: string }> {
  const artifact = await getArtifactOwned(db, userId, artifactId);
  return versionContentOf(db, artifact, version);
}

/**
 * Read-level artifact access (RBAC/teams tranche): the owner, the owning
 * conversation's owner, OR a member of a team the owning project is shared
 * with. Used ONLY by the download/export routes — mutation and the artifact
 * detail stay owner-only (getArtifactOwned above).
 */
export async function getArtifactReadable(db: DataStore, userId: number, artifactId: number): Promise<ArtifactRow> {
  const artifact = await db.get<ArtifactRow>(
    `SELECT a.* FROM artifacts a WHERE a.id = ? AND (
       EXISTS (SELECT 1 FROM projects p WHERE p.id = a.project_id AND p.user_id = ?)
       OR EXISTS (SELECT 1 FROM conversations c WHERE c.id = a.conversation_id AND c.user_id = ?)
       OR EXISTS (
         SELECT 1 FROM project_shares ps JOIN team_members tm ON tm.team_id = ps.team_id
         WHERE ps.project_id = a.project_id AND tm.user_id = ?
       )
     )`,
    [artifactId, userId, userId, userId]
  );
  if (!artifact) throw new HttpError(404, 'Artifact not found');
  return artifact;
}

export async function getVersionContentReadable(db: DataStore, userId: number, artifactId: number, version?: number): Promise<{ artifact: ArtifactRow; content: string }> {
  const artifact = await getArtifactReadable(db, userId, artifactId);
  return versionContentOf(db, artifact, version);
}

/** Head content, or the stored old version — one lookup for both access levels. */
async function versionContentOf(db: DataStore, artifact: ArtifactRow, version?: number): Promise<{ artifact: ArtifactRow; content: string }> {
  if (version === undefined || version === artifact.version) {
    return { artifact, content: artifact.content };
  }
  const row = await db.get<{ content: string }>(
    'SELECT content FROM artifact_versions WHERE artifact_id = ? AND version = ?',
    [artifact.id, version]
  );
  if (!row) throw new HttpError(404, 'Version not found');
  return { artifact, content: row.content };
}

export async function deleteArtifact(db: DataStore, userId: number, artifactId: number): Promise<void> {
  const artifact = await getArtifactOwned(db, userId, artifactId);
  await db.run('DELETE FROM artifacts WHERE id = ?', [artifact.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'artifact.delete', 'artifact ' + artifact.id,
  ]);
}
