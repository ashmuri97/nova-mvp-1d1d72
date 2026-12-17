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
  reviewProjectCode, listProjectReviews, buildReviewPrompt, validateReviewDocument,
  verifyQuote, REVIEW_LIMITS,
} from '../src/devstudio/review.js';
import { buildRepositorySnapshot } from '../src/devstudio/analysis.js';
import { HttpError } from '../src/router.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Development Studio, tranche 4: the code review agent (Phase 5).
 *
 * Coverage: mechanical quote verification (a verbatim citation is found with
 * its file; a fabricated citation is flagged, never dropped), the strict
 * JSON prompt in both languages (perspective mandates, target, focus, the
 * mandatory-quote instruction), strict validation (unknown verdict or
 * missing summary → honest 502; normalization to the documented caps;
 * quote-less findings dropped not invented), the service (wire request
 * shape, artifact/version/usage/audit rows, target/perspective/focus
 * validation, empty-repo honesty, no-fabrication on garbage output) and the
 * listing — plus one HTTP deployment test against a stub OpenAI-compatible
 * chat provider. No live provider is exercised anywhere.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-review-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مراجع');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع مراجعة']);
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
    id: 'stub-review-model',
    displayName: 'Stub review model',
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
  return { text, provider: 'stub', model: 'stub-review-model', tokensIn: 130, tokensOut: 350, costCredits: 0.08, latencyMs: 4 };
}

const CALC = 'export function calc(a: number, b: number) { return a + b; }';

const VALID_REVIEW = {
  verdict: 'request_changes',
  summary: 'دالة الجمع صحيحة لكن لا تحقق من المدخلات ولا توثيق.',
  findings: [
    {
      severity: 'warning',
      area: 'الأمان',
      quote: 'return a + b;',
      description: 'لا تحقق من نوعي المدخلين قبل الجمع.',
      suggestion: 'أضف تحققاً من الأعداد.',
    },
  ],
  suggestions: ['توثيق الدالة بتعليق موجز'],
};

// ---------- quote verification ----------

test('verifyQuote finds a verbatim citation with its file and flags fabrications', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-quote@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);

  assert.equal(verifyQuote(snap, 'return a + b;'), 'calc.ts', 'a verbatim quote resolves to its file');
  assert.equal(verifyQuote(snap, '  return a + b;  '), 'calc.ts', 'quote edges are trimmed before matching');
  assert.equal(verifyQuote(snap, 'return a - b; // غير موجود'), null, 'a fabricated citation is not found');
  assert.equal(verifyQuote(snap, ''), null, 'an empty quote is never verified');
});

// ---------- prompt ----------

test('review prompt carries the perspective mandate, target, focus and the mandatory-quote instruction', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-prompt@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);

  const ar = buildReviewPrompt(snap, 'security', 'calc.ts', 'المدخلات', 'ar');
  assert.ok(ar.includes('ركّز المراجعة على الأمان'), 'the security mandate rides the prompt');
  assert.ok(ar.includes('راجع الملف «calc.ts»'), 'the target rides the prompt');
  assert.ok(ar.includes('اهتم خاصة بـ: المدخلات'), 'the focus rides the prompt');
  assert.ok(ar.includes('«quote» إلزامية'), 'the mandatory-quote instruction is stated');
  assert.ok(ar.includes('يُتحقق منها آلياً'), 'the mechanical verification is announced to the model');
  assert.ok(ar.includes(String(REVIEW_LIMITS.findings)), 'the caps are stated');

  const en = buildReviewPrompt(snap, 'maintainability', null, '', 'en');
  assert.ok(en.includes('naming, structure, duplication'), 'the maintainability mandate rides the English prompt');
  assert.ok(en.includes('Review the repository as a whole'));
  assert.ok(en.includes('MANDATORY'));
  const general = buildReviewPrompt(snap, 'general', null, '', 'en');
  assert.ok(general.includes('correctness, security, performance, maintainability'), 'the general mandate covers all angles');
});

// ---------- validation ----------

test('validateReviewDocument verifies quotes mechanically and flags unverified ones honestly', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-validate@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);

  const raw = {
    verdict: 'request_changes',
    summary: 'ملخص المراجعة',
    findings: [
      { severity: 'warning', area: 'الأمان', quote: 'return a + b;', description: 'موجودة في اللقطة' },
      { severity: 'critical', area: 'منطق', quote: 'return a - b;', description: 'اقتباس مفبرك لا وجود له' },
      { severity: 'info', area: 'بلا اقتباس', description: 'تُهمل — بلا اقتباس' },
      { severity: 'info', area: 'بلا وصف', quote: 'return a + b;', description: '' },
    ],
    suggestions: ['اقتراح'],
  };
  const review = validateReviewDocument(raw, 'security', 'calc.ts', '', snap);
  assert.equal(review.findings.length, 2, 'quote-less or description-less findings are dropped, the rest kept');
  assert.equal(review.findings[0].quoteVerified, true);
  assert.equal(review.findings[0].quoteFile, 'calc.ts');
  assert.equal(review.findings[1].quoteVerified, false, 'a fabricated quote is flagged, never trusted');
  assert.equal(review.findings[1].quoteFile, null);
  assert.equal(review.verdict, 'request_changes');
  assert.equal(review.perspective, 'security');
  assert.equal(review.target, 'calc.ts');
  assert.equal(review.files.total, 1, 'the snapshot counts ride the stored review');
  assert.ok(review.createdAt);
});

test('validateReviewDocument normalizes over-length and caps the lists', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-normalize@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);
  const raw = {
    verdict: 'approve',
    summary: 'س'.repeat(REVIEW_LIMITS.summary + 100),
    findings: Array.from({ length: REVIEW_LIMITS.findings + 5 }, (_, i) => ({
      severity: 'WEIRD', area: 'x'.repeat(REVIEW_LIMITS.area + 10), quote: 'return a + b;',
      description: 'd'.repeat(REVIEW_LIMITS.description + 10), suggestion: 's'.repeat(REVIEW_LIMITS.suggestion + 10),
    })),
    suggestions: Array.from({ length: REVIEW_LIMITS.suggestions + 4 }, () => 'اقتراح'),
  };
  const review = validateReviewDocument(raw, 'general', null, '', snap);
  assert.equal(review.summary.length, REVIEW_LIMITS.summary, 'summary is trimmed, not rejected');
  assert.equal(review.findings.length, REVIEW_LIMITS.findings, 'the findings list is capped');
  assert.ok(review.findings.every((f) => f.severity === 'info'), 'unknown severities degrade to info');
  assert.ok(review.findings.every((f) => f.quoteVerified), 'the quote still verifies after trimming');
  assert.equal(review.suggestions.length, REVIEW_LIMITS.suggestions);
});

test('validateReviewDocument rejects structural mismatches with an honest 502', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-reject@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const snap = await buildRepositorySnapshot(db, projectId);
  assert.throws(() => validateReviewDocument('نص فقط', 'general', null, '', snap), /not a JSON object/);
  assert.throws(() => validateReviewDocument({}, 'general', null, '', snap), /no summary/);
  assert.throws(() => validateReviewDocument({ summary: 'ملخص' }, 'general', null, '', snap), /unknown verdict/);
  assert.throws(() => validateReviewDocument({ summary: 'ملخص', verdict: 'APPROVED' }, 'general', null, '', snap), /unknown verdict/);
  const err = (() => { try { validateReviewDocument(42, 'general', null, '', snap); return null; } catch (e) { return e as HttpError; } })();
  assert.ok(err && err.status === 502, 'the failure is a 502, never a fabricated review');
});

// ---------- service ----------

test('reviewProjectCode runs the wire request and stores artifact, usage and audit rows', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-happy@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);

  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify(VALID_REVIEW));
  });

  const report = await reviewProjectCode(db, gateway, userId, projectId, {
    target: 'calc.ts', perspective: 'security',
  }, 'ar');
  assert.equal(report.artifact.kind, 'review');
  assert.equal(report.artifact.version, 1);
  assert.equal(report.review.verdict, 'request_changes');
  assert.equal(report.review.perspective, 'security');
  assert.equal(report.review.target, 'calc.ts');
  assert.equal(report.verification.findingsTotal, 1);
  assert.equal(report.verification.quotesVerified, 1);
  assert.equal(report.verification.quotesUnverified, 0);
  assert.ok(report.budget && report.budget.scopes, 'budget status rides the report');

  assert.equal(captured.length, 1, 'exactly one completion through the gateway');
  assert.equal(captured[0].taskKind, 'analysis');
  assert.equal(captured[0].responseFormat, 'json');
  assert.equal(captured[0].language, 'ar');
  assert.ok(captured[0].messages[0].content.includes('ركّز المراجعة على الأمان'), 'the mandate rides the prompt');
  assert.ok(captured[0].messages[0].content.includes('calc.ts'), 'the snapshot rides the prompt');

  const artifact = await db.get<{ kind: string; content: string }>(
    'SELECT kind, content FROM artifacts WHERE id = ?', [report.artifact.id]
  );
  assert.ok(artifact);
  assert.equal(artifact.kind, 'review');
  const stored = JSON.parse(artifact.content) as { verdict: string; findings: Array<{ quoteVerified: boolean }> };
  assert.equal(stored.verdict, 'request_changes');
  assert.ok(stored.findings.every((f) => f.quoteVerified), 'the verified quotes are stored with the review');

  const version = await db.get<{ note: string }>('SELECT note FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]);
  assert.ok(version);
  assert.match(version.note, /request_changes · 1 findings \(1 verified quotes\)/);

  const usage = await db.get<{ task_kind: string; provider: string }>(
    'SELECT task_kind, provider FROM usage_events WHERE user_id = ?', [userId]
  );
  assert.ok(usage, 'the review is accounted');
  assert.equal(usage.task_kind, 'code_review');
  assert.equal(usage.provider, 'stub');

  const audit = await db.get<{ action: string; detail: string }>(
    'SELECT action, detail FROM audit_log WHERE user_id = ? ORDER BY id DESC', [userId]
  );
  assert.ok(audit);
  assert.equal(audit.action, 'review.run');
  assert.match(audit.detail, /request_changes · 1 findings \(1 verified quotes\) for calc\.ts \[security\]/);
});

test('reviewProjectCode validates target, perspective and focus — without accounting', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-400@example.com');
  const gateway = stubGateway(async () => okCompletion(JSON.stringify(VALID_REVIEW)));

  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /no files to review/.test(err.message)
  );
  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, { target: 'ghost.ts' }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /unknown target file "ghost\.ts"/.test(err.message)
  );
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, { perspective: 'style' }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /perspective must be one of/.test(err.message)
  );
  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, { target: 'x'.repeat(REVIEW_LIMITS.target + 1) }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /target must be at most/.test(err.message)
  );
  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, { focus: 'x'.repeat(REVIEW_LIMITS.focus + 1) }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 400 && /focus must be at most/.test(err.message)
  );
  const usage = await db.all('SELECT id FROM usage_events WHERE user_id = ?', [userId]);
  assert.equal(usage.length, 0, 'a rejected request is never accounted');
});

test('reviewProjectCode fails honestly on garbage output and stores nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-garbage@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const gateway = stubGateway(async () => okCompletion('ليس JSON {{'));
  await assert.rejects(
    () => reviewProjectCode(db, gateway, userId, projectId, {}, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 502
  );
  const artifacts = await db.all('SELECT id FROM artifacts WHERE project_id = ?', [projectId]);
  assert.equal(artifacts.length, 0, 'nothing is stored when the model output is invalid — no fabrication');
  const versions = await db.all('SELECT id FROM artifact_versions');
  assert.equal(versions.length, 0);
});

test('a fabricated quote is reported honestly in the counts, and listing works', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'rv-fabricated@example.com');
  await insertFile(db, projectId, userId, 'calc.ts', 'text/plain', CALC);
  const gateway = stubGateway(async () => okCompletion(JSON.stringify({
    verdict: 'comment',
    summary: 'ملاحظة واحدة موثَّقة وأخرى مفبركة.',
    findings: [
      { severity: 'info', area: 'أ', quote: 'return a + b;', description: 'موثَّقة' },
      { severity: 'warning', area: 'ب', quote: 'return a - b;', description: 'مفبركة' },
    ],
    suggestions: [],
  })));
  const report = await reviewProjectCode(db, gateway, userId, projectId, { perspective: 'maintainability' }, 'ar');
  assert.equal(report.verification.findingsTotal, 2);
  assert.equal(report.verification.quotesVerified, 1);
  assert.equal(report.verification.quotesUnverified, 1, 'the fabricated citation is counted, not hidden');
  assert.equal(report.review.findings[1].quoteVerified, false);

  const list = await listProjectReviews(db, projectId);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, report.artifact.id);
  assert.equal(list[0].name, 'مراجعة المستودع');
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
      choices: [{ message: { content: JSON.stringify(VALID_REVIEW) } }],
      usage: { prompt_tokens: 90, completion_tokens: 300 },
    }));
  });
});
const stubChatPort = await new Promise<number>((resolve) => {
  stubChatProvider.listen(0, '127.0.0.1', () => resolve((stubChatProvider.address() as AddressInfo).port));
});
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubChatPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-chat-key';
process.env.NOVA_OPENAI_MODEL = 'stub-chat-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-review-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubChatProvider.close(() => resolve()));
});

test('review endpoints over HTTP: run, list — auth, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.equal(unauth.status, 401, 'the review requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `review-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مُراجع' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع المراجعة' }),
  });
  const project = (await proj.json()) as { id: number };

  const empty = await fetch(`${base}/api/projects/${project.id}/review`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400, 'an empty repository is refused honestly, not reviewed');

  // Seed one repository file directly into the server's database.
  const httpDb = openDatabase(process.env.NOVA_DB_PATH as string);
  const owner = await httpDb.get<{ id: number }>('SELECT id FROM users ORDER BY id DESC LIMIT 1');
  assert.ok(owner);
  await httpDb.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [project.id, owner.id, 'calc.ts', 'text/plain', 55, CALC]
  );

  const bad = await fetch(`${base}/api/projects/${project.id}/review`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ perspective: 'style' }),
  });
  assert.equal(bad.status, 400, 'an unknown perspective is refused');

  const run = await fetch(`${base}/api/projects/${project.id}/review`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ target: 'calc.ts', perspective: 'security' }),
  });
  assert.equal(run.status, 200);
  const report = (await run.json()) as {
    artifact: { id: number; kind: string };
    review: { verdict: string; perspective: string; target: string; findings: Array<{ quoteVerified: boolean; quoteFile: string | null }> };
    verification: { quotesVerified: number; findingsTotal: number };
    completion: { model: string };
  };
  assert.equal(report.artifact.kind, 'review');
  assert.equal(report.review.verdict, 'request_changes');
  assert.equal(report.review.perspective, 'security');
  assert.equal(report.review.target, 'calc.ts');
  assert.equal(report.verification.quotesVerified, 1, 'the stub citation is mechanically verified against the seeded file');
  assert.equal(report.verification.findingsTotal, 1);
  assert.equal(report.review.findings[0].quoteFile, 'calc.ts');
  assert.equal(report.completion.model, 'stub-chat-model');
  assert.equal(capturedWire.length >= 1 && capturedWire[capturedWire.length - 1].responseFormat, 'json_object', 'structured output is requested on the wire');
  assert.ok(capturedWire[capturedWire.length - 1].prompt.includes('ركّز المراجعة على الأمان'), 'the mandate rides the wire request');

  const usage = await fetch(`${base}/api/usage/summary`, { headers: authHeaders });
  const usageData = (await usage.json()) as { byTask: Array<{ task_kind: string; calls: number }> };
  const reviewTask = usageData.byTask.find((r) => r.task_kind === 'code_review');
  assert.ok(reviewTask, 'the usage summary groups code reviews');
  assert.equal(reviewTask.calls, 1);

  const list = await fetch(`${base}/api/projects/${project.id}/reviews`, { headers: authHeaders });
  assert.equal(list.status, 200);
  const listData = (await list.json()) as { reviews: Array<{ id: number; name: string }> };
  assert.equal(listData.reviews.length, 1);
  assert.equal(listData.reviews[0].id, report.artifact.id);

  const view = await fetch(`${base}/api/artifacts/${report.artifact.id}`, { headers: authHeaders });
  const viewData = (await view.json()) as { kind: string; content: string };
  assert.equal(viewData.kind, 'review');
  const stored = JSON.parse(viewData.content) as { verdict: string; findings: Array<{ quoteVerified: boolean }> };
  assert.equal(stored.verdict, 'request_changes');
  assert.ok(stored.findings.every((f) => f.quoteVerified), 'verification flags ride the stored artifact');

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `review-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(foreign.status, 404, "another user's project is not found");
});
