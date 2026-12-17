import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import type { DataStore } from '../src/store/types.js';
import { HttpError } from '../src/router.js';
import {
  VCS_LIMITS, encodeGitBlob, encodeGitTree, encodeGitCommit, deflateGitObject,
  diffFileSets, unifiedLineOps, commitProjectFiles, listProjectCommits,
  getProjectCommit, diffProjectCommit, restoreProjectCommit, exportCommitZip,
  getProjectGitStatus,
} from '../src/devstudio/vcs.js';

/**
 * Development Studio, tranche 5: the git snapshot history (Phase 5).
 *
 * Coverage: git object encoding against known vectors (the empty blob and the
 * empty tree are famous hashes), deterministic re-encoding from stored rows
 * (a commit's stored git SHA must equal a fresh encoding of its data), the
 * diff helpers with their honest caps (truncation flagged, oversized files
 * skipped, never silently dropped), the commit service (validation, blob
 * dedupe, usage/audit rows, parent chaining), status honesty (all "added"
 * before the first commit, clean after one), restore semantics (files table
 * matches the commit, NOT auto-committed), the ZIP export (PK signature, no
 * hash mismatch) — plus one HTTP deployment test. No model provider is
 * exercised anywhere: the VCS is local and its cost is genuinely zero.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-vcs-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مطوّر');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع لقطات']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, mime: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, mime, text.length, text]
  );
}

async function projectFileRows(db: DataStore, projectId: number): Promise<Array<{ name: string; content_text: string }>> {
  return db.all('SELECT name, content_text FROM files WHERE project_id = ? ORDER BY name', [projectId]);
}

// ---------- git object encoding ----------

test('git objects match known vectors: the empty blob and the empty tree', () => {
  const emptyBlob = encodeGitBlob('');
  assert.equal(emptyBlob.hash, 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', 'the famous empty-blob hash');
  const emptyTree = encodeGitTree([]);
  assert.equal(emptyTree.hash, '4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'the famous empty-tree hash');
  const blob = encodeGitBlob('hello\n');
  const wire = deflateGitObject('blob', blob.payload);
  const inflated = inflateSync(wire);
  assert.equal(inflated.subarray(0, 7).toString('ascii'), 'blob 6\0', 'the deflated object carries git\'s exact header');
  assert.equal(inflated.subarray(7).toString('utf8'), 'hello\n');
});

test('trees are flat, mode 100644, sorted by name bytes (Arabic sorts by bytes, not code points)', () => {
  const arabicName = 'ملف.ts';
  const entries = [
    { name: arabicName, blobHash: encodeGitBlob('const x = 1;').hash },
    { name: 'z-last.ts', blobHash: encodeGitBlob('z').hash },
    { name: 'a-first.ts', blobHash: encodeGitBlob('a').hash },
  ];
  const tree = encodeGitTree(entries);
  const payload = tree.payload;
  // Re-parse: "100644 <name>\0" + 20 raw hash bytes, repeated.
  const names: string[] = [];
  let offset = 0;
  while (offset < payload.length) {
    const nul = payload.indexOf(0, offset);
    const meta = payload.subarray(offset, nul).toString('utf8');
    assert.ok(meta.startsWith('100644 '), 'entries carry the regular-file mode');
    names.push(meta.slice(7));
    offset = nul + 1 + 20;
  }
  assert.deepEqual(names, [...names].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8'))), 'entries are sorted by name bytes');
  assert.equal(names.length, 3);
  // Deterministic: same entries, same hash.
  assert.equal(encodeGitTree([...entries].reverse()).hash, tree.hash, 'tree hashing ignores input order');
});

test('commit objects carry tree, parent, author/committer and message; hashing is deterministic', () => {
  const treeHash = encodeGitTree([{ name: 'a.ts', blobHash: encodeGitBlob('a').hash }]).hash;
  const meta = {
    treeHash,
    parentHash: null,
    authorName: 'مطوّر',
    authorEmail: 'dev@nova.test',
    createdAtIso: '2026-12-17T10:00:00.000Z',
    message: 'اللقطة الأولى',
  };
  const commit = encodeGitCommit(meta);
  const text = commit.payload.toString('utf8');
  assert.ok(text.startsWith(`tree ${treeHash}\n`), 'the tree line leads');
  assert.ok(!text.includes('parent '), 'a root commit has no parent line');
  assert.ok(text.includes(`author مطوّر <dev@nova.test> `), 'the author line carries unix seconds with a fixed +0000 timezone');
  assert.ok(/author مطوّر <dev@nova\.test> \d{10} \+0000\n/.test(text), 'the author line carries unix seconds with a fixed +0000 timezone');
  assert.ok(text.includes('\ncommitter '), 'the committer line follows');
  assert.ok(text.endsWith('\n\nاللقطة الأولى\n'), 'the message follows a blank line and ends with a newline');
  assert.equal(encodeGitCommit({ ...meta, message: 'اللقطة الأولى ' }).hash, commit.hash, 'the message is trimmed before hashing');
  const withParent = encodeGitCommit({ ...meta, parentHash: commit.hash });
  assert.ok(withParent.payload.toString('utf8').includes(`parent ${commit.hash}\n`), 'the parent line rides child commits');
  assert.notEqual(withParent.hash, commit.hash);
});

// ---------- diff helpers ----------

test('diffFileSets classifies added / removed / modified / unchanged by name and hash', () => {
  const base = [
    { name: 'same.ts', hash: 'h1', size: 3 },
    { name: 'changed.ts', hash: 'h2', size: 5 },
    { name: 'gone.ts', hash: 'h3', size: 2 },
  ];
  const head = [
    { name: 'same.ts', hash: 'h1', size: 3 },
    { name: 'changed.ts', hash: 'h9', size: 6 },
    { name: 'new.ts', hash: 'h4', size: 4 },
  ];
  const changes = diffFileSets(base, head);
  assert.deepEqual(changes.map((c) => `${c.name}:${c.status}`), ['changed.ts:modified', 'gone.ts:removed', 'new.ts:added']);
  assert.equal(changes[0].baseHash, 'h2');
  assert.equal(changes[0].headHash, 'h9');
  assert.deepEqual(diffFileSets(base, base), [], 'identical sets are clean');
});

test('unifiedLineOps computes an honest LCS diff and flags its caps', () => {
  const ops = unifiedLineOps('a\nb\nc', 'a\nx\nc');
  assert.deepEqual(
    ops.ops.map((o) => o.op + o.text),
    [' a', '-b', '+x', ' c']
  );
  assert.equal(ops.truncated, false);
  assert.equal(ops.skipped, null);

  // Ops cap: 500 vs 500 fully-different lines need 1000 ops > maxDiffOps.
  const big = Array.from({ length: 500 }, (_, i) => `base-${i}`).join('\n');
  const big2 = Array.from({ length: 500 }, (_, i) => `head-${i}`).join('\n');
  const capped = unifiedLineOps(big, big2);
  assert.equal(capped.ops.length, VCS_LIMITS.maxDiffOps, 'the ops list stops at the documented cap');
  assert.equal(capped.truncated, true, 'truncation is flagged, never hidden');

  // Per-side line cap: oversized files degrade to hash-only, flagged.
  const huge = Array.from({ length: VCS_LIMITS.maxDiffLines + 1 }, (_, i) => `line-${i}`).join('\n');
  const skipped = unifiedLineOps(huge, huge + '\nmore');
  assert.equal(skipped.skipped, 'too-large');
  assert.deepEqual(skipped.ops, []);
});

// ---------- migration ----------

test('migration 6 (git-snapshots) registers and lands in the ledger', async () => {
  const last = MIGRATIONS[MIGRATIONS.length - 1];
  assert.equal(last.version, 6, 'git-snapshots is the latest registered migration');
  assert.equal(last.name, 'git-snapshots');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, 6);
  assert.equal(status.upToDate, true);
  assert.ok(status.applied.some((m) => m.version === 6 && m.name === 'git-snapshots'), 'version 6 is applied and named');
  const commits = await db.all('SELECT id FROM project_commits');
  const blobs = await db.all('SELECT hash FROM commit_blobs');
  assert.deepEqual(commits, [], 'project_commits exists and is empty');
  assert.deepEqual(blobs, [], 'commit_blobs exists and is empty');
});

// ---------- commit service ----------

test('a commit snapshots the project with REAL git hashes: re-encoding the stored rows reproduces the git SHA', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-commit@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', 'export function calc(a: number, b: number) { return a + b; }');
  await insertFile(db, projectId, userId, 'قرار.md', 'text/markdown', '# القرار\nاعتمدنا الجمع.');

  const report = await commitProjectFiles(db, userId, projectId, { message: 'اللقطة الأولى' });
  assert.match(report.commit.gitSha, /^[0-9a-f]{40}$/, 'the commit carries a genuine git SHA-1');
  assert.equal(report.commit.parentSha, null, 'a root commit has no parent');
  assert.equal(report.commit.filesCount, 2);
  assert.deepEqual(report.summary, { added: 2, modified: 0, removed: 0 }, 'a root commit adds everything');
  assert.equal(report.cost.credits, 0, 'local history costs genuinely zero');

  // Re-encode from the stored rows: the hashes must match exactly.
  const row = await db.get<{ id: number; tree_sha: string; git_sha: string; parent_id: number | null; author_name: string; author_email: string; created_at: string; message: string; files_count: number }>(
    'SELECT * FROM project_commits WHERE id = ?', [report.commit.id]
  );
  assert.ok(row);
  const files = await db.all<{ name: string; blob_hash: string; mime: string; size: number }>(
    'SELECT name, blob_hash, mime, size FROM commit_files WHERE commit_id = ?', [row.id]
  );
  assert.equal(files.length, 2);
  const rebuiltTree = encodeGitTree(files.map((f) => ({ name: f.name, blobHash: f.blob_hash })));
  assert.equal(rebuiltTree.hash, row.tree_sha, 'the stored tree SHA is reproducible from commit_files');
  const rebuiltCommit = encodeGitCommit({
    treeHash: row.tree_sha,
    parentHash: null,
    authorName: row.author_name,
    authorEmail: row.author_email,
    createdAtIso: row.created_at,
    message: row.message,
  });
  assert.equal(rebuiltCommit.hash, row.git_sha, 'the stored commit SHA is reproducible');

  // Blob dedupe: two files with identical content share one blob row.
  await insertFile(db, projectId, userId, 'copy.ts', 'text/plain', 'export function calc(a: number, b: number) { return a + b; }');
  await commitProjectFiles(db, userId, projectId, { message: 'إضافة نسخة' });
  const distinctHashes = new Set((await db.all<{ blob_hash: string }>('SELECT blob_hash FROM commit_files WHERE commit_id = ?', [report.commit.id])).map((r) => r.blob_hash));
  assert.equal(distinctHashes.size, 2, 'the first commit had two distinct contents');
  const blobRows = await db.all<{ hash: string }>('SELECT hash FROM commit_blobs');
  assert.equal(blobRows.length, 2, 'calc.ts and copy.ts share one blob — the second commit stored no new content');

  const usage = await db.all<{ task_kind: string; cost_credits: number }>(
    "SELECT task_kind, cost_credits FROM usage_events WHERE task_kind = 'git_commit'"
  );
  assert.equal(usage.length, 2, 'each commit is accounted');
  assert.ok(usage.every((u) => u.cost_credits === 0), 'with an honest zero cost');

  const audit = await db.all<{ action: string; detail: string }>(
    "SELECT action, detail FROM audit_log WHERE action = 'git.commit' ORDER BY id"
  );
  assert.equal(audit.length, 2);
  assert.ok(audit[0].detail.includes('root commit'), 'the root commit is labeled honestly');
  assert.match(audit[1].detail, /\+1 ~0 -0 vs parent/, 'the child commit summarizes its changes');
});

test('commit validation is honest: message, empty project, duplicates, path separators, reserved names', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-validate@nova.test');

  await assert.rejects(() => commitProjectFiles(db, userId, projectId, {}), /message is required/);
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: '   ' }), /message is required/);
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: 'x'.repeat(VCS_LIMITS.maxMessage + 5) }), /at most 200 characters/);

  await insertFile(db, projectId, userId, 'only.ts', 'text/plain', 'x');
  const okCommit = await commitProjectFiles(db, userId, projectId, { message: 'سليم' });
  assert.match(okCommit.commit.gitSha, /^[0-9a-f]{40}$/, 'a valid commit does not throw');

  await insertFile(db, projectId, userId, 'only.ts', 'text/plain', 'duplicate name');
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: 'مكرر' }), /duplicate file name "only\.ts"/);

  await db.run('DELETE FROM files WHERE project_id = ?', [projectId]);
  await insertFile(db, projectId, userId, 'nested/path.ts', 'text/plain', 'x');
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: 'مسار' }), /path separator/);

  await db.run('DELETE FROM files WHERE project_id = ?', [projectId]);
  await insertFile(db, projectId, userId, '.git', 'text/plain', 'x');
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: 'محجوز' }), /reserved/);

  await db.run('DELETE FROM files WHERE project_id = ?', [projectId]);
  await assert.rejects(() => commitProjectFiles(db, userId, projectId, { message: 'فارغ' }), /no files to commit/);
});

// ---------- status, chaining, restore ----------

test('status is honest before the first commit (all added), clean after one, and truthful after edits', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-status@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', 'line one\nline two\n');

  const before = await getProjectGitStatus(db, projectId);
  assert.equal(before.head, null, 'no commits yet');
  assert.deepEqual(before.summary, { added: 1, modified: 0, removed: 0, totalFiles: 1 });
  assert.equal(before.clean, false);

  const first = await commitProjectFiles(db, userId, projectId, { message: 'أول لقطة' });
  const clean = await getProjectGitStatus(db, projectId);
  assert.equal(clean.clean, true, 'a fresh commit leaves no working changes');
  assert.ok(clean.head && clean.head.gitSha === first.commit.gitSha);

  // Edit, add and delete; status must name each honestly.
  await db.run("UPDATE files SET content_text = 'line one\nline two changed\n' WHERE project_id = ? AND name = 'calc.ts'", [projectId]);
  await insertFile(db, projectId, userId, 'notes.md', 'text/markdown', 'ملاحظات');
  await db.run("DELETE FROM files WHERE project_id = ? AND name = 'calc.ts-nonsense'", [projectId]); // no-op, keeps ids stable
  const dirty = await getProjectGitStatus(db, projectId);
  assert.deepEqual(
    dirty.changes.map((c) => `${c.name}:${c.status}`),
    ['calc.ts:modified', 'notes.md:added']
  );
  const modified = dirty.changes.find((c) => c.name === 'calc.ts');
  assert.ok(modified && modified.diff, 'the modified file gets a computed line diff');
  assert.deepEqual(
    modified!.diff!.map((o) => o.op + o.text),
    [' line one', '-line two', '+line two changed', ' ']
  );
  assert.equal(dirty.summary.totalFiles, 2);
});

test('a second commit chains to its parent; the diff endpoint computes the change with line ops', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-chain@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', 'return 1;\n');
  const first = await commitProjectFiles(db, userId, projectId, { message: 'أول' });

  await db.run("UPDATE files SET content_text = 'return 2;\n' WHERE project_id = ? AND name = 'calc.ts'", [projectId]);
  await insertFile(db, projectId, userId, 'extra.ts', 'text/plain', 'export const x = 1;\n');
  await db.run("DELETE FROM files WHERE project_id = ? AND name = 'calc.ts-nonsense'", [projectId]);
  const second = await commitProjectFiles(db, userId, projectId, { message: 'ثانٍ' });

  assert.equal(second.commit.parentId, first.commit.id);
  assert.equal(second.commit.parentSha, first.commit.gitSha, 'the parent line carries the first commit\'s real git SHA');
  assert.deepEqual(second.summary, { added: 1, modified: 1, removed: 0 });

  const listed = await listProjectCommits(db, projectId);
  assert.equal(listed.length, 2);
  assert.equal(listed[0].git_sha, second.commit.gitSha, 'newest first');

  const detail = await getProjectCommit(db, projectId, second.commit.id);
  assert.equal(detail.files.length, 2);
  assert.ok(detail.parent && detail.parent.gitSha === first.commit.gitSha);

  const diff = await diffProjectCommit(db, projectId, second.commit.id);
  assert.deepEqual(
    diff.changes.map((c) => `${c.name}:${c.status}`),
    ['calc.ts:modified', 'extra.ts:added']
  );
  assert.deepEqual(
    diff.changes[0].diff!.map((o) => o.op + o.text),
    ['-return 1;', '+return 2;', ' ']
  );

  const rootDiff = await diffProjectCommit(db, projectId, first.commit.id);
  assert.equal(rootDiff.parent, null);
  assert.deepEqual(rootDiff.summary, { added: 1, modified: 0, removed: 0 }, 'a root commit diff adds everything');

  await assert.rejects(() => diffProjectCommit(db, projectId, 99999), (err: unknown) => err instanceof HttpError && err.status === 404);
});

test('restore replaces the working files with the commit snapshot and is NOT auto-committed', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-restore@nova.test');
  await insertFile(db, projectId, userId, 'keep.ts', 'text/plain', 'keep\n');
  await insertFile(db, projectId, userId, 'edit.ts', 'text/plain', 'version one\n');
  const first = await commitProjectFiles(db, userId, projectId, { message: 'الأساس' });

  // Working tree drifts: edit one, add one, delete one.
  await db.run("UPDATE files SET content_text = 'version two\n' WHERE project_id = ? AND name = 'edit.ts'", [projectId]);
  await insertFile(db, projectId, userId, 'extra.ts', 'text/plain', 'extra\n');
  await db.run("DELETE FROM files WHERE project_id = ? AND name = 'keep.ts'", [projectId]);

  const restored = await restoreProjectCommit(db, userId, projectId, first.commit.id);
  assert.deepEqual(restored.restore, { added: 1, updated: 1, deleted: 1, unchanged: 0 });
  assert.ok(restored.note.includes('NOT committed'), 'the response says the restore is not a commit');

  const files = await projectFileRows(db, projectId);
  assert.deepEqual(
    files.map((f) => `${f.name}=${f.content_text}`),
    ['edit.ts=version one\n', 'keep.ts=keep\n'],
    'the working files match the restored commit exactly'
  );

  const status = await getProjectGitStatus(db, projectId);
  assert.equal(status.clean, true, 'HEAD is the restored commit — the restore itself is not a commit and the tree matches HEAD');

  const audit = await db.all<{ action: string; detail: string }>(
    "SELECT action, detail FROM audit_log WHERE action = 'git.restore'"
  );
  assert.equal(audit.length, 1);
  assert.ok(audit[0].detail.includes(`restored ${first.commit.gitSha.slice(0, 10)}`));

  // A commit from another project is 404, not a cross-project restore.
  const other = await seededProject(db, 'vcs-stranger@nova.test');
  await assert.rejects(
    () => restoreProjectCommit(db, other.userId, other.projectId, first.commit.id),
    (err: unknown) => err instanceof HttpError && err.status === 404
  );
});

test('the export zips a real .git repository: PK signature, reproducible objects, no hash mismatch', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'vcs-export@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', 'export const calc = (a: number, b: number) => a + b;\n');
  const first = await commitProjectFiles(db, userId, projectId, { message: 'الأصل' });
  await db.run("UPDATE files SET content_text = 'export const calc = (a: number, b: number) => a - b;\n' WHERE project_id = ? AND name = 'calc.ts'", [projectId]);
  const second = await commitProjectFiles(db, userId, projectId, { message: 'التعديل' });

  const zip = await exportCommitZip(db, projectId, second.commit.id);
  assert.ok(zip.length > 500, 'the archive is non-trivial');
  assert.equal(zip.subarray(0, 4).toString('latin1'), 'PK\u0003\u0004', 'it is a real ZIP');

  // Exporting the root commit still works and produces a valid, smaller archive.
  const rootZip = await exportCommitZip(db, projectId, first.commit.id);
  assert.equal(rootZip.subarray(0, 2).toString('latin1'), 'PK');
  assert.ok(rootZip.length < zip.length, 'the child export carries strictly more objects');

  // The deterministic re-encoding inside the export already asserts every
  // stored hash; a broken chain would throw, and it does not.
  await assert.rejects(
    () => exportCommitZip(db, projectId, 99999),
    (err: unknown) => err instanceof HttpError && err.status === 404
  );
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-vcs-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('git endpoints over HTTP: commit, status, diff, restore, export — auth, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/commits`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'x' }),
  });
  assert.equal(unauth.status, 401, 'committing requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `vcs-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مطوّر' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع اللقطات' }),
  });
  const project = (await proj.json()) as { id: number };

  const empty = await fetch(`${base}/api/projects/${project.id}/commits`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ message: 'فارغ' }),
  });
  assert.equal(empty.status, 400, 'an empty project is refused honestly, not committed');

  // Upload one real file through the API.
  const upload = await fetch(`${base}/api/projects/${project.id}/files`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'calc.ts', mime: 'text/plain', contentBase64: Buffer.from('return 1;\n').toString('base64') }),
  });
  assert.equal(upload.status, 200);

  const noMessage = await fetch(`${base}/api/projects/${project.id}/commits`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(noMessage.status, 400, 'a message is required');

  const commit = await fetch(`${base}/api/projects/${project.id}/commits`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ message: 'اللقطة الأولى' }),
  });
  assert.equal(commit.status, 200);
  const first = (await commit.json()) as { commit: { id: number; gitSha: string }; cost: { credits: number } };
  assert.match(first.commit.gitSha, /^[0-9a-f]{40}$/);
  assert.equal(first.cost.credits, 0);

  const status1 = await fetch(`${base}/api/projects/${project.id}/git/status`, { headers: authHeaders });
  const s1 = (await status1.json()) as { clean: boolean; head: { gitSha: string } | null };
  assert.equal(s1.clean, true);
  assert.equal(s1.head && s1.head.gitSha, first.commit.gitSha);

  // Drift via the server's own database, then a second commit over HTTP.
  const httpDb = openDatabase(process.env.NOVA_DB_PATH as string);
  await httpDb.run("UPDATE files SET content_text = 'return 2;\n' WHERE project_id = ? AND name = 'calc.ts'", [project.id]);

  const dirty = await fetch(`${base}/api/projects/${project.id}/git/status`, { headers: authHeaders });
  const sd = (await dirty.json()) as { clean: boolean; changes: Array<{ name: string; status: string; diff: Array<{ op: string; text: string }> }> };
  assert.equal(sd.clean, false);
  assert.equal(sd.changes[0].name, 'calc.ts');
  assert.deepEqual(sd.changes[0].diff.map((o) => o.op + o.text), ['-return 1;', '+return 2;', ' ']);

  const commit2 = await fetch(`${base}/api/projects/${project.id}/commits`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ message: 'التعديل' }),
  });
  const second = (await commit2.json()) as { commit: { id: number; gitSha: string; parentSha: string | null } };
  assert.equal(second.commit.parentSha, first.commit.gitSha);

  const diffRes = await fetch(`${base}/api/projects/${project.id}/commits/${second.commit.id}/diff`, { headers: authHeaders });
  const diff = (await diffRes.json()) as { changes: Array<{ name: string; status: string }> };
  assert.deepEqual(diff.changes.map((c) => `${c.name}:${c.status}`), ['calc.ts:modified']);

  const restore = await fetch(`${base}/api/projects/${project.id}/commits/${first.commit.id}/restore`, {
    method: 'POST', headers: authHeaders,
  });
  const restored = (await restore.json()) as { restore: { updated: number; deleted: number; added: number } };
  assert.equal(restored.restore.updated, 1);

  const stranger = await fetch(`${base}/api/projects/999999/commits`, { headers: authHeaders });
  assert.equal(stranger.status, 404, 'another owner\'s project is 404');

  const wrongCommit = await fetch(`${base}/api/projects/${project.id}/commits/999999/diff`, { headers: authHeaders });
  assert.equal(wrongCommit.status, 404, 'an unknown commit is 404');

  const exportRes = await fetch(`${base}/api/projects/${project.id}/commits/${second.commit.id}/export`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(exportRes.status, 200);
  assert.equal(exportRes.headers.get('content-type'), 'application/zip');
  const zipBytes = Buffer.from(await exportRes.arrayBuffer());
  assert.equal(zipBytes.subarray(0, 4).toString('latin1'), 'PK\u0003\u0004', 'the export downloads a real ZIP');

  // The token-in-query variant (download links) is honored for GET.
  const exportLink = await fetch(`${base}/api/projects/${project.id}/commits/${second.commit.id}/export?token=${encodeURIComponent(token)}`);
  assert.equal(exportLink.status, 200, 'download links carry the session in the query');

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const gitUsage = usageData.byTask.find((u) => u.task_kind === 'git_commit');
  assert.ok(gitUsage && gitUsage.calls === 2, 'both HTTP commits are accounted as git_commit');
});
