import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { ModelInfo, CompletionRequest, CompletionResult } from '../src/gateway/types.js';
import {
  analyzeRepository, listProjectAnalyses, buildRepositorySnapshot, buildAnalysisPrompt,
  validateAnalysisDocument, ANALYSIS_LIMITS,
} from '../src/devstudio/analysis.js';
import { HttpError } from '../src/router.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Development Studio, tranche 2: model-driven repository analysis (Phase 5).
 *
 * Coverage: the capped snapshot builder (per-file truncation, the file-count
 * and total-character budgets with honest truncated/skipped counts), the
 * strict JSON prompt in both languages (file markers, caps, focus), strict
 * validation of model output (structural mismatch → honest 502; over-length
 * and unknown severity → normalized to the documented caps), the service
 * (wire request shape, artifact/version/usage/audit rows, budget reporting,
 * input validation, no-fabrication on garbage output, empty-repo honesty)
 * and the listing — plus one HTTP deployment test against a stub
 * OpenAI-compatible chat provider. No live provider is exercised anywhere.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-analysis-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مطور');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع ملفات']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, mime: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, mime, text.length, text]
  );
}

function fakeChatModel(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelInfo {
  return {
    id: 'stub-analysis-model',
    displayName: 'Stub analysis model',
    capabilities: ['analysis'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: impl,
  };
}

function stubGateway(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelGateway {
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(fakeChatModel(impl));
  return gateway;
}

function okCompletion(text: string): CompletionResult {
  return { text, provider: 'stub', model: 'stub-analysis-model', tokensIn: 120, tokensOut: 300, costCredits: 0.07, latencyMs: 4 };
}

const VALID_ANALYSIS = {
  summary: 'مستودع صغير لواجهة برمجية: خدمة HTTP واحدة وسجلات قواعد بيانات واضحة، دون اختبارات.',
  languages: ['TypeScript', 'SQL'],
  stack: ['Node.js', 'node:http', 'SQLite'],
  findings: [
    { severity: 'warning', area: 'الأمان', description: 'لا يوجد تحقق من طول نص الترحيب قبل تخزينه.', suggestion: 'أضف سقفاً صريحاً لطول النص.' },
    { severity: 'info', area: 'البنية', description: 'المنطق والنماذج في ملف واحد.' },
  ],
  suggestions: ['فصل المنطق عن النماذج', 'إضافة اختبارات وحدة'],
};

// ---------- snapshot ----------

test('snapshot includes files with per-file truncation and honest counts', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'snap-small@example.com');
  await insertFile(db, projectId, userId, 'a.ts', 'text/plain', 'const x = 1;\n'.repeat(10));
  const longText = 'x'.repeat(ANALYSIS_LIMITS.perFileChars + 500);
  await insertFile(db, projectId, userId, 'b.ts', 'text/plain', longText);
  await insertFile(db, projectId, userId, 'c.bin', 'application/octet-stream', '');

  const snap = await buildRepositorySnapshot(db, projectId);
  assert.equal(snap.totalFiles, 3);
  assert.equal(snap.includedFiles, 3);
  assert.equal(snap.skippedFiles, 0);
  assert.equal(snap.truncatedFiles, 1, 'only the over-cap file is truncated');
  const b = snap.files.find((f) => f.name === 'b.ts');
  assert.ok(b);
  assert.equal(b.text.length, ANALYSIS_LIMITS.perFileChars, 'per-file text is capped');
  assert.equal(b.chars, longText.length, 'the original length is still reported');
  assert.equal(b.truncated, true);
  assert.ok(snap.snapshotChars <= ANALYSIS_LIMITS.maxSnapshotChars);
  assert.equal(snap.files[0].name, 'a.ts', 'files are ordered by name');
});

test('snapshot enforces the file-count and total-character budgets', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'snap-budget@example.com');
  const count = ANALYSIS_LIMITS.maxFiles + 3;
  for (let i = 0; i < count; i++) {
    await insertFile(db, projectId, userId, `f${String(i).padStart(2, '0')}.txt`, 'text/plain', 'x'.repeat(100));
  }
  const snap = await buildRepositorySnapshot(db, projectId);
  assert.equal(snap.includedFiles, ANALYSIS_LIMITS.maxFiles, 'the file-count cap is enforced');
  assert.equal(snap.totalFiles, count);
  assert.equal(snap.skippedFiles, 3, 'files beyond the cap are skipped, not hidden');
  assert.equal(snap.truncatedFiles, 0);

  const db2 = freshDb();
  const { userId: u2, projectId: p2 } = await seededProject(db2, 'snap-budget2@example.com');
  // exactly the total budget (10 × perFileChars), then one more file
  for (let i = 0; i < ANALYSIS_LIMITS.maxSnapshotChars / ANALYSIS_LIMITS.perFileChars; i++) {
    await insertFile(db2, p2, u2, `p${String(i).padStart(2, '0')}.txt`, 'text/plain', 'y'.repeat(ANALYSIS_LIMITS.perFileChars));
  }
  await insertFile(db2, p2, u2, 'z-last.txt', 'text/plain', 'z'.repeat(100));
  const snap2 = await buildRepositorySnapshot(db2, p2);
  assert.equal(snap2.includedFiles, ANALYSIS_LIMITS.maxSnapshotChars / ANALYSIS_LIMITS.perFileChars);
  assert.equal(snap2.skippedFiles, 1, 'the total budget exhausted → the next file is skipped');
  assert.equal(snap2.truncatedFiles, 0, 'files at exactly the per-file cap are not marked truncated');
  assert.equal(snap2.snapshotChars, ANALYSIS_LIMITS.maxSnapshotChars);
});

test('snapshot of an empty project reports zero files honestly', async () => {
  const db = freshDb();
  const { projectId } = await seededProject(db, 'snap-empty@example.com');
  const snap = await buildRepositorySnapshot(db, projectId);
  assert.equal(snap.totalFiles, 0);
  assert.equal(snap.files.length, 0);
});

// ---------- prompt ----------

test('analysis prompt carries the snapshot, markers, caps and focus (ar + en)', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'prompt@example.com');
  await insertFile(db, projectId, userId, 'hello.ts', 'text/plain', 'export function hi(name: string) { return "hi " + name; }');
  await insertFile(db, projectId, userId, 'huge.ts', 'text/plain', 'a'.repeat(ANALYSIS_LIMITS.perFileChars + 10));
  const snap = await buildRepositorySnapshot(db, projectId);

  const ar = buildAnalysisPrompt(snap, 'ركّز على الأمان', 'ar');
  assert.ok(ar.includes('hello.ts'));
  assert.ok(ar.includes('huge.ts'));
  assert.ok(ar.includes('[مقتطع]'), 'truncated files are marked in Arabic');
  assert.ok(ar.includes('ركّز على الأمان'), 'the focus question rides the prompt');
  assert.ok(ar.includes(String(ANALYSIS_LIMITS.findings)), 'the caps are stated');
  assert.ok(ar.includes(`مضمّن ${snap.includedFiles} من ${snap.totalFiles}`), 'the honest counts are stated');

  const en = buildAnalysisPrompt(snap, 'focus on security', 'en');
  assert.ok(en.includes('[TRUNCATED]'), 'truncated files are marked in English');
  assert.ok(en.includes('focus on security'));
  assert.ok(en.includes('Return valid JSON only'));
});

// ---------- validation ----------

test('validateAnalysisDocument normalizes over-length and unknown values to the caps', () => {
  const snap = { files: [], totalFiles: 2, includedFiles: 2, truncatedFiles: 0, skippedFiles: 0, snapshotChars: 10 } as const;
  const raw = {
    summary: 'س'.repeat(ANALYSIS_LIMITS.summary + 100),
    languages: Array.from({ length: ANALYSIS_LIMITS.languages + 4 }, (_, i) => `لغة ${i}`),
    stack: Array.from({ length: ANALYSIS_LIMITS.stack + 4 }, (_, i) => `تقنية ${i}`),
    findings: [
      { severity: 'CRITICAL', area: 'x'.repeat(ANALYSIS_LIMITS.area + 10), description: 'وصف', suggestion: 's'.repeat(ANALYSIS_LIMITS.suggestion + 10) },
      { severity: 'warning', description: 'بدون منطقة' },
      { severity: 'info', area: 'بلا وصف', description: '' }, // dropped: no description
      { description: 'بدون درجة خطورة', area: 'عام' }, // severity defaults to info
    ],
    suggestions: Array.from({ length: ANALYSIS_LIMITS.suggestions + 4 }, (_, i) => `اقتراح ${i}`),
  };
  const doc = validateAnalysisDocument(raw, '', snap as never);
  assert.equal(doc.summary.length, ANALYSIS_LIMITS.summary, 'summary is trimmed, not rejected');
  assert.equal(doc.languages.length, ANALYSIS_LIMITS.languages);
  assert.equal(doc.stack.length, ANALYSIS_LIMITS.stack);
  assert.equal(doc.findings.length, 3, 'the empty-description finding is dropped, the rest are kept');
  assert.equal(doc.findings[0].severity, 'info', 'an unknown severity degrades to info, honestly');
  assert.equal(doc.findings[0].area.length, ANALYSIS_LIMITS.area);
  assert.ok(doc.findings[0].suggestion && doc.findings[0].suggestion.length <= ANALYSIS_LIMITS.suggestion);
  assert.equal(doc.findings[1].area, '');
  assert.equal(doc.findings[2].severity, 'info');
  assert.equal(doc.suggestions.length, ANALYSIS_LIMITS.suggestions);
  assert.equal(doc.files.total, 2, 'the snapshot counts ride the stored document');
  assert.ok(doc.createdAt);
});

test('validateAnalysisDocument rejects structural mismatches with an honest 502', () => {
  const snap = { files: [], totalFiles: 1, includedFiles: 1, truncatedFiles: 0, skippedFiles: 0, snapshotChars: 10 } as never;
  assert.throws(() => validateAnalysisDocument('مجرد نص', '', snap), /not a JSON object/);
  assert.throws(() => validateAnalysisDocument([1, 2], '', snap), /not a JSON object/);
  assert.throws(() => validateAnalysisDocument({}, '', snap), /no summary/);
  assert.throws(() => validateAnalysisDocument({ summary: '   ' }, '', snap), /no summary/);
  const err = (() => { try { validateAnalysisDocument(42, '', snap); return null; } catch (e) { return e as HttpError; } })();
  assert.ok(err && err.status === 502, 'the failure is a 502, never a fabricated analysis');
});

// ---------- service ----------

test('analyzeRepository runs the wire request and stores artifact, usage and audit rows', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'svc-happy@example.com');
  await insertFile(db, projectId, userId, 'hello.ts', 'text/plain', 'export function hi(name: string) { return "hi " + name; }\n'.repeat(5));

  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify(VALID_ANALYSIS));
  });

  const report = await analyzeRepository(db, gateway, userId, projectId, { focus: 'ركّز على الأمان' }, 'ar');
  assert.equal(report.artifact.kind, 'analysis');
  assert.equal(report.artifact.version, 1);
  assert.equal(report.analysis.summary, VALID_ANALYSIS.summary);
  assert.equal(report.analysis.focus, 'ركّز على الأمان', 'the focus is stored with the analysis');
  assert.equal(report.context.totalFiles, 1);
  assert.equal(report.context.includedFiles, 1);
  assert.equal(report.completion.model, 'stub-analysis-model');
  assert.ok(report.budget && report.budget.scopes, 'budget status rides the report');

  assert.equal(captured.length, 1, 'exactly one completion through the gateway');
  assert.equal(captured[0].taskKind, 'analysis');
  assert.equal(captured[0].responseFormat, 'json');
  assert.equal(captured[0].language, 'ar');
  assert.ok(captured[0].messages[0].content.includes('hello.ts'), 'the snapshot rides the prompt');

  const artifact = await db.get<{ kind: string; name: string; content: string }>(
    'SELECT kind, name, content FROM artifacts WHERE id = ?', [report.artifact.id]
  );
  assert.ok(artifact);
  assert.equal(artifact.kind, 'analysis');
  const stored = JSON.parse(artifact.content) as { files: { total: number; included: number } };
  assert.equal(stored.files.total, 1, 'the stored JSON carries the honest snapshot counts');

  const version = await db.get<{ version: number; note: string }>(
    'SELECT version, note FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]
  );
  assert.ok(version);
  assert.equal(version.version, 1);
  assert.match(version.note, /analyzed 1\/1 files/);

  const usage = await db.get<{ task_kind: string; provider: string; cost_credits: number }>(
    'SELECT task_kind, provider, cost_credits FROM usage_events WHERE user_id = ?', [userId]
  );
  assert.ok(usage, 'the analysis is accounted');
  assert.equal(usage.task_kind, 'repository_analysis');
  assert.equal(usage.provider, 'stub');

  const audit = await db.get<{ action: string; detail: string }>(
    'SELECT action, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC', [userId]
  );
  assert.ok(audit);
  assert.equal(audit.action, 'repo.analyze');
  assert.match(audit.detail, /project \d+: 1\/1 files \(0 truncated, 0 skipped\)/);
});

test('analyzeRepository refuses honest 400s: empty repository and oversized focus', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'svc-400@example.com');
  const gateway = stubGateway(async () => okCompletion(JSON.stringify(VALID_ANALYSIS)));
  await assert.rejects(
    () => analyzeRepository(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /no files to analyze/.test(err.message)
  );
  await insertFile(db, projectId, userId, 'a.txt', 'text/plain', 'hello');
  await assert.rejects(
    () => analyzeRepository(db, gateway, userId, projectId, { focus: 'x'.repeat(ANALYSIS_LIMITS.focus + 1) }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /focus must be at most/.test(err.message)
  );
  const usage = await db.all('SELECT id FROM usage_events WHERE user_id = ?', [userId]);
  assert.equal(usage.length, 0, 'a rejected request is never accounted');
});

test('analyzeRepository fails honestly on garbage model output and stores nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'svc-garbage@example.com');
  await insertFile(db, projectId, userId, 'a.txt', 'text/plain', 'hello world');
  const gateway = stubGateway(async () => okCompletion('هذا ليس JSON صالحاً للتحليل {{'));
  await assert.rejects(
    () => analyzeRepository(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 502
  );
  const artifacts = await db.all('SELECT id FROM artifacts WHERE project_id = ?', [projectId]);
  assert.equal(artifacts.length, 0, 'nothing is stored when the model output is invalid — no fabrication');
  const versions = await db.all('SELECT id FROM artifact_versions');
  assert.equal(versions.length, 0);
});

test('analyzeRepository serves the English prompt and listProjectAnalyses lists stored analyses', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'svc-en@example.com');
  await insertFile(db, projectId, userId, 'main.ts', 'text/plain', 'export const main = () => 42;');
  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify({ ...VALID_ANALYSIS, summary: 'A small repository with one entry point.' }));
  });

  const report = await analyzeRepository(db, gateway, userId, projectId, {}, 'en');
  assert.equal(captured[0].language, 'en');
  assert.ok(captured[0].messages[0].content.includes('expert software engineer'), 'the English prompt is used');
  assert.deepEqual(report.analysis.languages, VALID_ANALYSIS.languages);

  const list = await listProjectAnalyses(db, projectId);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, report.artifact.id);
  assert.equal(list[0].name, 'A small repository with one entry point.');
});

// ---------- HTTP deployment (stub chat provider, real server) ----------

const capturedWire: Array<{ prompt: string; responseFormat?: unknown }> = [];
const stubChatProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw) as { messages?: Array<{ content: string }>; response_format?: { type?: string } };
    capturedWire.push({ prompt: body.messages?.[0]?.content ?? '', responseFormat: body.response_format?.type });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(VALID_ANALYSIS) } }],
      usage: { prompt_tokens: 80, completion_tokens: 300 },
    }));
  });
});
const stubChatPort = await new Promise<number>((resolve) => {
  stubChatProvider.listen(0, '127.0.0.1', () => resolve((stubChatProvider.address() as AddressInfo).port));
});
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubChatPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-chat-key';
process.env.NOVA_OPENAI_MODEL = 'stub-chat-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-analysis-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubChatProvider.close(() => resolve()));
});

test('analysis endpoints over HTTP: run, list, view — auth, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/analyze`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(unauth.status, 401, 'analysis requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `analysis-http-${Date.now()}@nova.test`, password: 'password-123', name: 'محلل' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع التحليل' }),
  });
  const project = (await proj.json()) as { id: number };

  const empty = await fetch(`${base}/api/projects/${project.id}/analyze`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400, 'an empty repository is refused honestly, not analyzed');

  // Seed one repository file directly into the server's database.
  const httpDb = openDatabase(process.env.NOVA_DB_PATH as string);
  const owner = await httpDb.get<{ id: number }>('SELECT id FROM users ORDER BY id DESC LIMIT 1');
  assert.ok(owner);
  await httpDb.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [project.id, owner.id, 'calc.ts', 'text/plain', 64, 'export function calc(a: number, b: number) { return a + b; }']
  );

  const run = await fetch(`${base}/api/projects/${project.id}/analyze`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ focus: 'ركّز على قابلية الاختبار' }),
  });
  assert.equal(run.status, 200);
  const report = (await run.json()) as {
    artifact: { id: number; kind: string }; analysis: { summary: string; focus?: string };
    context: { totalFiles: number; includedFiles: number }; completion: { model: string };
  };
  assert.equal(report.artifact.kind, 'analysis');
  assert.equal(report.analysis.summary, VALID_ANALYSIS.summary);
  assert.equal(report.analysis.focus, 'ركّز على قابلية الاختبار');
  assert.equal(report.context.totalFiles, 1);
  assert.equal(report.context.includedFiles, 1);
  assert.equal(report.completion.model, 'stub-chat-model');
  assert.equal(capturedWire.length >= 1 && capturedWire[capturedWire.length - 1].responseFormat, 'json_object', 'structured output is requested on the wire');
  assert.ok(capturedWire[capturedWire.length - 1].prompt.includes('calc.ts'), 'the file snapshot rides the wire request');

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const analysisTask = usageData.byTask.find((r) => r.task_kind === 'repository_analysis');
  assert.ok(analysisTask, 'the usage summary groups repository analyses');
  assert.equal(analysisTask.calls, 1);

  const list = await fetch(`${base}/api/projects/${project.id}/analyses`, { headers: authHeaders });
  assert.equal(list.status, 200);
  const listData = (await list.json()) as { analyses: Array<{ id: number; name: string }> };
  assert.equal(listData.analyses.length, 1);
  assert.equal(listData.analyses[0].id, report.artifact.id);

  const view = await fetch(`${base}/api/artifacts/${report.artifact.id}`, { headers: authHeaders });
  assert.equal(view.status, 200);
  const viewData = (await view.json()) as { kind: string; content: string };
  assert.equal(viewData.kind, 'analysis');
  const stored = JSON.parse(viewData.content) as { files: { total: number } };
  assert.equal(stored.files.total, 1, 'the stored artifact carries the honest snapshot counts');

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `analysis-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(foreign.status, 404, "another user's project is not found");
  const foreignList = await fetch(`${base}/api/projects/${project.id}/analyses`, {
    headers: { Authorization: `Bearer ${strangerToken}` },
  });
  assert.equal(foreignList.status, 404);
});
