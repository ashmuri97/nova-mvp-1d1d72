import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { buildZip, ZipEntry } from '../exports/zip.js';

/**
 * Development Studio, Phase 5 tranche 5: git-style snapshot history.
 *
 * The project's uploaded files (their EXTRACTED text — the same layer analysis,
 * tests and review work on) are snapshotted into commits that are stored in the
 * database AND encoded as real git objects: blobs, a flat tree and a commit
 * object, hashed with git's exact object format (sha1 of "<kind> <len>\0" +
 * payload). The stored commit therefore carries a genuine git SHA-1, and the
 * export endpoint zips a real `.git` repository (loose objects, a single
 * `main` branch, linear history) that any git installation can read.
 *
 * Honesty policy, in the same spirit as the rest of the studio:
 * - Commits snapshot the extracted text layer — binary fidelity is lost
 *   upstream at extraction, so a commit of a PDF is a commit of its text.
 * - Line diffs are computed within documented caps and say so when skipped.
 * - Restore replaces the project's files with the commit's snapshot (insert /
 *   update / delete) and is NOT auto-committed: the restore itself shows up as
 *   working changes against HEAD until the user commits it.
 * - No remotes, no push/pull, no branches/merges: history is linear on one
 *   branch. This is a snapshot VCS that speaks git's object format, not a
 *   wrapper around the git binary.
 */
export const VCS_LIMITS = {
  /** Commit message cap (characters). */
  maxMessage: 200,
  /** Maximum files per commit / per status comparison. */
  maxFiles: 200,
  /** Maximum commits listed. */
  maxCommits: 100,
  /** Maximum files rendered per diff response. */
  maxDiffFiles: 100,
  /** Per-side line cap for LCS line diffs; larger files degrade to hash-only. */
  maxDiffLines: 800,
  /** Emitted diff ops per file before truncation is flagged. */
  maxDiffOps: 400,
  /** Modified files per response that get a computed line diff; the rest are hash-only. */
  maxLineDiffs: 20,
} as const;

// ---------- git object encoding (pure, no DB) ----------

export interface GitObject {
  /** The git SHA-1 of the full object ("<kind> <len>\0" + payload). */
  hash: string;
  /** The payload bytes (without the "<kind> <len>\0" header). */
  payload: Buffer;
}

function gitObjectBuffer(kind: 'blob' | 'tree' | 'commit', payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${kind} ${payload.length}\0`, 'ascii'), payload]);
}

function hashGitObject(kind: 'blob' | 'tree' | 'commit', payload: Buffer): string {
  return createHash('sha1').update(gitObjectBuffer(kind, payload)).digest('hex');
}

/** Encode a text blob exactly as git would (content is the extracted text). */
export function encodeGitBlob(content: string): GitObject {
  const payload = Buffer.from(content, 'utf8');
  return { hash: hashGitObject('blob', payload), payload };
}

export interface TreeEntry {
  name: string;
  blobHash: string;
}

/** Encode a flat git tree (mode 100644, entries sorted by name bytes). */
export function encodeGitTree(entries: TreeEntry[]): GitObject {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')));
  const parts: Buffer[] = [];
  for (const entry of sorted) {
    parts.push(Buffer.from(`100644 ${entry.name}\0`, 'utf8'), Buffer.from(entry.blobHash, 'hex'));
  }
  const payload = Buffer.concat(parts);
  return { hash: hashGitObject('tree', payload), payload };
}

export interface CommitMeta {
  treeHash: string;
  parentHash: string | null;
  authorName: string;
  authorEmail: string;
  /** ISO-8601 commit timestamp; encoded as unix seconds with fixed +0000. */
  createdAtIso: string;
  message: string;
}

/** Encode a git commit object (author = committer, fixed +0000 timezone). */
export function encodeGitCommit(meta: CommitMeta): GitObject {
  const seconds = Math.floor(Date.parse(meta.createdAtIso) / 1000);
  if (!Number.isFinite(seconds)) throw new HttpError(500, 'invalid commit timestamp');
  const ident = `${meta.authorName} <${meta.authorEmail}> ${seconds} +0000`;
  const lines = [`tree ${meta.treeHash}`];
  if (meta.parentHash) lines.push(`parent ${meta.parentHash}`);
  lines.push(`author ${ident}`, `committer ${ident}`, '', meta.message.trim());
  const payload = Buffer.from(lines.join('\n') + '\n', 'utf8');
  return { hash: hashGitObject('commit', payload), payload };
}

/** Deflate a loose object (".git/objects/xx/yyyy" wire format). */
export function deflateGitObject(kind: 'blob' | 'tree' | 'commit', payload: Buffer): Buffer {
  return deflateSync(gitObjectBuffer(kind, payload));
}

// ---------- diff helpers (pure, no DB) ----------

export type FileChangeStatus = 'added' | 'removed' | 'modified';

export interface LineDiffOp {
  op: '+' | '-' | ' ';
  text: string;
}

export interface FileChange {
  name: string;
  status: FileChangeStatus;
  baseHash: string | null;
  headHash: string | null;
  baseSize: number;
  headSize: number;
  /** Line-level ops for a modified file, when computed within the caps. */
  diff?: LineDiffOp[];
  /** True when the line diff hit the ops cap and was cut short. */
  diffTruncated?: boolean;
  /** Set when the line diff was skipped: 'too-large' (per-side line cap) or 'too-many-files' (per-response cap). */
  diffSkipped?: 'too-large' | 'too-many-files';
}

export interface FileSetEntry {
  name: string;
  hash: string;
  size: number;
}

/** Compare two file sets by name and hash (no line diffs; sizes in characters). */
export function diffFileSets(base: FileSetEntry[], head: FileSetEntry[]): FileChange[] {
  const baseMap = new Map(base.map((f) => [f.name, f]));
  const headMap = new Map(head.map((f) => [f.name, f]));
  const names = [...new Set([...base.map((f) => f.name), ...head.map((f) => f.name)])];
  names.sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const changes: FileChange[] = [];
  for (const name of names) {
    const b = baseMap.get(name);
    const h = headMap.get(name);
    if (b && h) {
      if (b.hash !== h.hash) {
        changes.push({ name, status: 'modified', baseHash: b.hash, headHash: h.hash, baseSize: b.size, headSize: h.size });
      }
    } else if (h) {
      changes.push({ name, status: 'added', baseHash: null, headHash: h.hash, baseSize: 0, headSize: h.size });
    } else if (b) {
      changes.push({ name, status: 'removed', baseHash: b.hash, headHash: null, baseSize: b.size, headSize: 0 });
    }
  }
  return changes;
}

/** Compute a line-level diff (LCS) within the documented caps; never throws. */
export function unifiedLineOps(baseText: string, headText: string): { ops: LineDiffOp[]; truncated: boolean; skipped: 'too-large' | null } {
  const base = baseText.split('\n');
  const head = headText.split('\n');
  if (base.length > VCS_LIMITS.maxDiffLines || head.length > VCS_LIMITS.maxDiffLines) {
    return { ops: [], truncated: false, skipped: 'too-large' };
  }
  const n = base.length;
  const m = head.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = base[i] === head[j]
        ? dp[(i + 1) * (m + 1) + (j + 1)] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + (j + 1)]);
    }
  }
  const ops: LineDiffOp[] = [];
  let truncated = false;
  let i = 0;
  let j = 0;
  const push = (op: '+' | '-' | ' ', text: string): boolean => {
    if (ops.length >= VCS_LIMITS.maxDiffOps) { truncated = true; return false; }
    ops.push({ op, text });
    return true;
  };
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === head[j]) {
      if (!push(' ', base[i])) break;
      i++; j++;
    } else if (i < n && j < m && dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)]) {
      if (!push('-', base[i])) break;
      i++;
    } else if (j < m) {
      if (!push('+', head[j])) break;
      j++;
    } else {
      if (!push('-', base[i])) break;
      i++;
    }
  }
  return { ops, truncated, skipped: null };
}

// ---------- storage ----------

interface ProjectFileRow {
  id: number;
  name: string;
  mime: string;
  content_text: string;
}

export interface CommitRow {
  id: number;
  project_id: number;
  user_id: number;
  message: string;
  parent_id: number | null;
  tree_sha: string;
  git_sha: string;
  author_name: string;
  author_email: string;
  files_count: number;
  created_at: string;
}

interface CommitFileRow {
  name: string;
  mime: string;
  blob_hash: string;
  size: number;
}

async function loadProjectFiles(db: DataStore, projectId: number): Promise<ProjectFileRow[]> {
  return db.all<ProjectFileRow>(
    'SELECT id, name, mime, content_text FROM files WHERE project_id = ? ORDER BY id',
    [projectId]
  );
}

async function getHead(db: DataStore, projectId: number): Promise<CommitRow | undefined> {
  return db.get<CommitRow>(
    'SELECT * FROM project_commits WHERE project_id = ? ORDER BY id DESC LIMIT 1',
    [projectId]
  );
}

async function getCommit(db: DataStore, projectId: number, commitId: number): Promise<CommitRow> {
  const commit = await db.get<CommitRow>(
    'SELECT * FROM project_commits WHERE id = ? AND project_id = ?',
    [commitId, projectId]
  );
  if (!commit) throw new HttpError(404, 'Commit not found');
  return commit;
}

async function getCommitFiles(db: DataStore, commitId: number): Promise<CommitFileRow[]> {
  return db.all<CommitFileRow>(
    'SELECT name, mime, blob_hash, size FROM commit_files WHERE commit_id = ? ORDER BY name',
    [commitId]
  );
}

/** Validate that a file name can live in a flat git tree; refuse anything else honestly. */
function assertFlatGitName(name: string): void {
  if (name.includes('/') || name.includes('\\')) {
    throw new HttpError(400, `file name "${name}" contains a path separator — snapshots support flat file names only`);
  }
  if (name === '.git') {
    throw new HttpError(400, 'file name ".git" is reserved and cannot be snapshotted');
  }
  if (/[\u0000-\u001f]/.test(name)) {
    throw new HttpError(400, `file name "${name}" contains control characters`);
  }
}

// ---------- service: commit ----------

export interface CommitInput {
  message?: unknown;
}

export interface CommitReport {
  commit: {
    id: number;
    gitSha: string;
    treeSha: string;
    message: string;
    parentId: number | null;
    parentSha: string | null;
    filesCount: number;
    createdAt: string;
  };
  changes: FileChange[];
  summary: { added: number; modified: number; removed: number };
  cost: { credits: 0; accountedTaskKind: 'git_commit' };
}

/** Snapshot the project's current files as a commit (real git object hashes). */
export async function commitProjectFiles(
  db: DataStore,
  userId: number,
  projectId: number,
  input: CommitInput
): Promise<CommitReport> {
  if (typeof input.message !== 'string' || input.message.trim().length === 0) {
    throw new HttpError(400, 'message is required');
  }
  const message = input.message.trim();
  if (message.length > VCS_LIMITS.maxMessage) {
    throw new HttpError(400, `message must be at most ${VCS_LIMITS.maxMessage} characters`);
  }

  const files = await loadProjectFiles(db, projectId);
  if (files.length === 0) {
    throw new HttpError(400, 'no files to commit — upload repository files to the project first');
  }
  if (files.length > VCS_LIMITS.maxFiles) {
    throw new HttpError(400, `project has ${files.length} files — commits support at most ${VCS_LIMITS.maxFiles}`);
  }
  const seen = new Set<string>();
  for (const f of files) {
    assertFlatGitName(f.name);
    if (seen.has(f.name)) {
      throw new HttpError(400, `duplicate file name "${f.name}" — resolve duplicates before committing`);
    }
    seen.add(f.name);
  }

  const head = await getHead(db, projectId);
  const user = await db.get<{ name: string; email: string }>('SELECT name, email FROM users WHERE id = ?', [userId]);
  const createdAt = new Date().toISOString();

  const blobs = new Map<string, GitObject>(files.map((f): [string, GitObject] => {
    const blob = encodeGitBlob(f.content_text);
    return [f.name, blob];
  }));
  const tree = encodeGitTree(files.map((f) => ({ name: f.name, blobHash: blobs.get(f.name)!.hash })));
  const commitObj = encodeGitCommit({
    treeHash: tree.hash,
    parentHash: head ? head.git_sha : null,
    authorName: user ? user.name : 'unknown',
    authorEmail: user ? user.email : 'unknown@nova.local',
    createdAtIso: createdAt,
    message,
  });

  // Change summary against the parent (all "added" for a root commit).
  const headFiles: FileSetEntry[] = head
    ? (await getCommitFiles(db, head.id)).map((f) => ({ name: f.name, hash: f.blob_hash, size: f.size }))
    : [];
  const currentSet: FileSetEntry[] = files.map((f) => ({ name: f.name, hash: blobs.get(f.name)!.hash, size: f.content_text.length }));
  const changes = diffFileSets(headFiles, currentSet);
  const summary = {
    added: changes.filter((c) => c.status === 'added').length,
    modified: changes.filter((c) => c.status === 'modified').length,
    removed: changes.filter((c) => c.status === 'removed').length,
  };

  const started = Date.now();
  const commitId = await db.transaction(async () => {
    for (const f of files) {
      const blob = blobs.get(f.name)!;
      const existing = await db.get<{ hash: string }>('SELECT hash FROM commit_blobs WHERE hash = ?', [blob.hash]);
      if (!existing) {
        await db.run(
          'INSERT INTO commit_blobs (hash, size, content) VALUES (?, ?, ?)',
          [blob.hash, f.content_text.length, f.content_text]
        );
      }
    }
    const res = await db.insert(
      'INSERT INTO project_commits (project_id, user_id, message, parent_id, tree_sha, git_sha, author_name, author_email, files_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [projectId, userId, message, head ? head.id : null, tree.hash, commitObj.hash, user ? user.name : 'unknown', user ? user.email : 'unknown@nova.local', files.length, createdAt]
    );
    for (const f of files) {
      await db.run(
        'INSERT INTO commit_files (commit_id, name, mime, blob_hash, size) VALUES (?, ?, ?, ?, ?)',
        [res.id, f.name, f.mime, blobs.get(f.name)!.hash, f.content_text.length]
      );
    }
    return res.id;
  });

  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, 0, 0, 0, ?)',
    [userId, 'nova-local', 'vcs-snapshot', 'git_commit', Date.now() - started]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'git.commit',
    `project ${projectId}: ${commitObj.hash.slice(0, 10)} · ${files.length} files` +
      (head ? ` (+${summary.added} ~${summary.modified} -${summary.removed} vs parent)` : ' (root commit)'),
  ]);

  return {
    commit: {
      id: commitId,
      gitSha: commitObj.hash,
      treeSha: tree.hash,
      message,
      parentId: head ? head.id : null,
      parentSha: head ? head.git_sha : null,
      filesCount: files.length,
      createdAt,
    },
    changes,
    summary,
    cost: { credits: 0, accountedTaskKind: 'git_commit' },
  };
}

/** List a project's commits (newest first), without loading file contents. */
export async function listProjectCommits(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; git_sha: string; tree_sha: string; message: string; parent_id: number | null; files_count: number; created_at: string }>> {
  return db.all(
    'SELECT id, git_sha, tree_sha, message, parent_id, files_count, created_at FROM project_commits WHERE project_id = ? ORDER BY id DESC LIMIT ?',
    [projectId, VCS_LIMITS.maxCommits]
  );
}

// ---------- service: status ----------

export interface GitStatusReport {
  head: { id: number; gitSha: string; message: string; filesCount: number; createdAt: string } | null;
  changes: FileChange[];
  summary: { added: number; modified: number; removed: number; totalFiles: number };
  clean: boolean;
}

/** Compare the project's current files with the latest commit (honest status). */
export async function getProjectGitStatus(db: DataStore, projectId: number): Promise<GitStatusReport> {
  const files = await loadProjectFiles(db, projectId);
  if (files.length > VCS_LIMITS.maxFiles) {
    throw new HttpError(400, `project has ${files.length} files — status supports at most ${VCS_LIMITS.maxFiles}`);
  }
  const head = await getHead(db, projectId);
  const headFiles: FileSetEntry[] = head
    ? (await getCommitFiles(db, head.id)).map((f) => ({ name: f.name, hash: f.blob_hash, size: f.size }))
    : [];
  const currentSet: FileSetEntry[] = files.map((f) => ({ name: f.name, hash: encodeGitBlob(f.content_text).hash, size: f.content_text.length }));
  const changes = diffFileSets(headFiles, currentSet);
  let lineDiffs = 0;
  for (const change of changes) {
    if (change.status !== 'modified') continue;
    if (lineDiffs >= VCS_LIMITS.maxLineDiffs) { change.diffSkipped = 'too-many-files'; continue; }
    lineDiffs++;
    const current = files.find((f) => f.name === change.name)!;
    const baseRow = head
      ? await db.get<{ content: string }>(
          'SELECT cb.content FROM commit_files cf JOIN commit_blobs cb ON cb.hash = cf.blob_hash WHERE cf.commit_id = ? AND cf.name = ?',
          [head.id, change.name]
        )
      : undefined;
    const ops = unifiedLineOps(baseRow ? baseRow.content : '', current.content_text);
    if (ops.skipped) { change.diffSkipped = ops.skipped; continue; }
    change.diff = ops.ops;
    change.diffTruncated = ops.truncated;
  }
  return {
    head: head ? { id: head.id, gitSha: head.git_sha, message: head.message, filesCount: head.files_count, createdAt: head.created_at } : null,
    changes,
    summary: {
      added: changes.filter((c) => c.status === 'added').length,
      modified: changes.filter((c) => c.status === 'modified').length,
      removed: changes.filter((c) => c.status === 'removed').length,
      totalFiles: files.length,
    },
    clean: changes.length === 0,
  };
}

// ---------- service: commit detail & diff ----------

export interface CommitDetail {
  commit: {
    id: number;
    gitSha: string;
    treeSha: string;
    message: string;
    parentId: number | null;
    parentSha: string | null;
    authorName: string;
    authorEmail: string;
    filesCount: number;
    createdAt: string;
  };
  parent: { id: number; gitSha: string; message: string; createdAt: string } | null;
  files: Array<{ name: string; mime: string; blobHash: string; size: number }>;
}

/** One commit with its file list (no contents loaded). */
export async function getProjectCommit(db: DataStore, projectId: number, commitId: number): Promise<CommitDetail> {
  const commit = await getCommit(db, projectId, commitId);
  const parent = commit.parent_id
    ? await db.get<CommitRow>('SELECT * FROM project_commits WHERE id = ?', [commit.parent_id])
    : undefined;
  const files = await getCommitFiles(db, commit.id);
  return {
    commit: {
      id: commit.id,
      gitSha: commit.git_sha,
      treeSha: commit.tree_sha,
      message: commit.message,
      parentId: commit.parent_id,
      parentSha: parent ? parent.git_sha : null,
      authorName: commit.author_name,
      authorEmail: commit.author_email,
      filesCount: commit.files_count,
      createdAt: commit.created_at,
    },
    parent: parent ? { id: parent.id, gitSha: parent.git_sha, message: parent.message, createdAt: parent.created_at } : null,
    files: files.map((f) => ({ name: f.name, mime: f.mime, blobHash: f.blob_hash, size: f.size })),
  };
}

export interface CommitDiffReport {
  commit: { id: number; gitSha: string; message: string; createdAt: string };
  parent: { id: number; gitSha: string; message: string; createdAt: string } | null;
  changes: FileChange[];
  summary: { added: number; modified: number; removed: number };
}

/** Diff one commit against its parent (root commit: everything is "added"). */
export async function diffProjectCommit(db: DataStore, projectId: number, commitId: number): Promise<CommitDiffReport> {
  const commit = await getCommit(db, projectId, commitId);
  const parent = commit.parent_id
    ? await db.get<CommitRow>('SELECT * FROM project_commits WHERE id = ?', [commit.parent_id])
    : undefined;
  const commitFiles = await getCommitFiles(db, commit.id);
  const parentFiles: CommitFileRow[] = parent ? await getCommitFiles(db, parent.id) : [];
  const changes = diffFileSets(
    parentFiles.map((f) => ({ name: f.name, hash: f.blob_hash, size: f.size })),
    commitFiles.map((f) => ({ name: f.name, hash: f.blob_hash, size: f.size }))
  ).slice(0, VCS_LIMITS.maxDiffFiles);
  let lineDiffs = 0;
  for (const change of changes) {
    if (change.status !== 'modified') continue;
    if (lineDiffs >= VCS_LIMITS.maxLineDiffs) { change.diffSkipped = 'too-many-files'; continue; }
    lineDiffs++;
    const baseRow = parent
      ? await db.get<{ content: string }>(
          'SELECT cb.content FROM commit_files cf JOIN commit_blobs cb ON cb.hash = cf.blob_hash WHERE cf.commit_id = ? AND cf.name = ?',
          [parent.id, change.name]
        )
      : undefined;
    const headRow = await db.get<{ content: string }>(
      'SELECT cb.content FROM commit_files cf JOIN commit_blobs cb ON cb.hash = cf.blob_hash WHERE cf.commit_id = ? AND cf.name = ?',
      [commit.id, change.name]
    );
    const ops = unifiedLineOps(baseRow ? baseRow.content : '', headRow ? headRow.content : '');
    if (ops.skipped) { change.diffSkipped = ops.skipped; continue; }
    change.diff = ops.ops;
    change.diffTruncated = ops.truncated;
  }
  return {
    commit: { id: commit.id, gitSha: commit.git_sha, message: commit.message, createdAt: commit.created_at },
    parent: parent ? { id: parent.id, gitSha: parent.git_sha, message: parent.message, createdAt: parent.created_at } : null,
    changes,
    summary: {
      added: changes.filter((c) => c.status === 'added').length,
      modified: changes.filter((c) => c.status === 'modified').length,
      removed: changes.filter((c) => c.status === 'removed').length,
    },
  };
}

// ---------- service: restore ----------

export interface RestoreReport {
  commit: { id: number; gitSha: string; message: string; createdAt: string };
  restore: { added: number; updated: number; deleted: number; unchanged: number };
  note: string;
}

/** Replace the project's files with a commit's snapshot; NOT auto-committed. */
export async function restoreProjectCommit(
  db: DataStore,
  userId: number,
  projectId: number,
  commitId: number
): Promise<RestoreReport> {
  const commit = await getCommit(db, projectId, commitId);
  const target = await db.all<{ name: string; mime: string; size: number; content: string }>(
    'SELECT cf.name, cf.mime, cf.size, cb.content FROM commit_files cf JOIN commit_blobs cb ON cb.hash = cf.blob_hash WHERE cf.commit_id = ? ORDER BY cf.name',
    [commit.id]
  );
  const current = await loadProjectFiles(db, projectId);
  const currentByName = new Map<string, ProjectFileRow>(current.map((f): [string, ProjectFileRow] => [f.name, f]));
  const targetNames = new Set(target.map((f) => f.name));

  let added = 0;
  let updated = 0;
  let unchanged = 0;
  await db.transaction(async () => {
    for (const f of target) {
      const existing = currentByName.get(f.name);
      if (!existing) {
        await db.run(
          'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
          [projectId, userId, f.name, f.mime, f.size, f.content]
        );
        added++;
      } else if (existing.content_text !== f.content) {
        await db.run(
          'UPDATE files SET mime = ?, size = ?, content_text = ? WHERE id = ?',
          [f.mime, f.size, f.content, existing.id]
        );
        updated++;
      } else {
        unchanged++;
      }
    }
    for (const f of current) {
      if (!targetNames.has(f.name)) {
        await db.run('DELETE FROM files WHERE id = ?', [f.id]);
      }
    }
  });
  const deleted = current.filter((f) => !targetNames.has(f.name)).length;

  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'git.restore',
    `project ${projectId}: restored ${commit.git_sha.slice(0, 10)} · +${added} ~${updated} -${deleted}`,
  ]);

  return {
    commit: { id: commit.id, gitSha: commit.git_sha, message: commit.message, createdAt: commit.created_at },
    restore: { added, updated, deleted, unchanged },
    note: 'working files now match the commit — the restore itself is NOT committed; it shows as working changes against HEAD until committed',
  };
}

// ---------- service: export ----------

/**
 * Build a ZIP containing a real `.git` repository (loose objects, single
 * `main` branch, linear history up to this commit) plus the commit's files
 * as the working tree. Deterministic: objects are re-encoded from the stored
 * rows and their hashes are asserted against the stored git SHAs.
 */
export async function exportCommitZip(db: DataStore, projectId: number, commitId: number): Promise<Buffer> {
  const head = await getCommit(db, projectId, commitId);
  // Walk the chain root-first.
  const chain: CommitRow[] = [head];
  while (chain[0].parent_id) {
    const parent = await db.get<CommitRow>('SELECT * FROM project_commits WHERE id = ?', [chain[0].parent_id]);
    if (!parent) throw new HttpError(500, 'broken commit chain — parent row missing');
    chain.unshift(parent);
  }

  const objects = new Map<string, { kind: 'blob' | 'tree' | 'commit'; payload: Buffer }>();
  const add = (hash: string, kind: 'blob' | 'tree' | 'commit', obj: GitObject): void => {
    if (obj.hash !== hash) {
      throw new HttpError(500, `object hash mismatch: stored ${hash}, re-encoded ${obj.hash}`);
    }
    if (!objects.has(hash)) objects.set(hash, { kind, payload: obj.payload });
  };

  for (const commit of chain) {
    const files = await getCommitFiles(db, commit.id);
    for (const f of files) {
      const blobRow = await db.get<{ content: string }>('SELECT content FROM commit_blobs WHERE hash = ?', [f.blob_hash]);
      if (!blobRow) throw new HttpError(500, `missing blob ${f.blob_hash}`);
      add(f.blob_hash, 'blob', encodeGitBlob(blobRow.content));
    }
    const tree = encodeGitTree(files.map((f) => ({ name: f.name, blobHash: f.blob_hash })));
    add(commit.tree_sha, 'tree', tree);
    const parentRow = commit.parent_id
      ? await db.get<{ git_sha: string }>('SELECT git_sha FROM project_commits WHERE id = ?', [commit.parent_id])
      : undefined;
    const commitObj = encodeGitCommit({
      treeHash: commit.tree_sha,
      parentHash: parentRow ? parentRow.git_sha : null,
      authorName: commit.author_name,
      authorEmail: commit.author_email,
      createdAtIso: commit.created_at,
      message: commit.message,
    });
    add(commit.git_sha, 'commit', commitObj);
  }

  const entries: ZipEntry[] = [
    { name: '.git/HEAD', data: 'ref: refs/heads/main\n' },
    { name: '.git/config', data: '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n' },
    { name: '.git/refs/heads/main', data: `${head.git_sha}\n` },
  ];
  for (const [hash, obj] of objects) {
    entries.push({ name: `.git/objects/${hash.slice(0, 2)}/${hash.slice(2)}`, data: deflateGitObject(obj.kind, obj.payload) });
  }
  // Working tree at the exported commit (the extracted-text layer, as stored).
  for (const f of await getCommitFiles(db, head.id)) {
    const blobRow = await db.get<{ content: string }>('SELECT content FROM commit_blobs WHERE hash = ?', [f.blob_hash]);
    if (!blobRow) throw new HttpError(500, `missing blob ${f.blob_hash}`);
    entries.push({ name: f.name, data: blobRow.content });
  }
  return buildZip(entries);
}
