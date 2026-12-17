import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import { extractJson } from '../gateway/util.js';
import { budgetStatus, budgetWarnings, BudgetSummary } from '../budget.js';
import { Language } from '../language.js';
import { runSandboxedCode } from './sandbox.js';
import { buildRepositorySnapshot, RepositorySnapshot } from './analysis.js';

/**
 * Development Studio service (Phase 5, tranche 3): model-driven test
 * generation over the files uploaded to a project.
 *
 * The chat gateway receives the same capped snapshot as repository analysis
 * (tranche 2) plus an optional target file, and is asked for a strict JSON
 * suite of self-contained test cases. Every generated case is then EXECUTED
 * in the tranche-1 sandbox (`node:vm`, hard timeout) and its outcome is
 * recorded honestly per case: ran, failed (threw), broken code (SyntaxError)
 * or timed out. The suite is stored as a project artifact of kind "tests",
 * accounted as a `usage_events` row (task_kind "test_generation") plus a
 * `tests.generate` audit row.
 *
 * Honest limitations, documented rather than hidden:
 * - The sandbox has no module system, so cases must be self-contained
 *   snippets: the model is instructed to INLINE the logic it tests from the
 *   snapshot. Cases therefore exercise a *quoted copy* of the target logic,
 *   never the live files — drift between the snapshot and the real code is
 *   invisible to the run, and the docs say exactly that.
 * - Execution is the tranche-1 sandbox: synchronous JavaScript only, defense
 *   against accidents, not a security boundary; node:vm isolation has the
 *   same documented residual limits as code runs.
 * - Captured console output is NOT persisted — only each case's outcome
 *   (ok, result, error kind/message, duration).
 * - Analysis-quality caveats apply here too: structural validation checks
 *   the shape; whether the cases are *good* tests is the model's to own.
 */

/** Content caps for the prompt and the validated suite. */
export const TESTGEN_LIMITS = {
  target: 200,
  focus: 1000,
  cases: 12,
  caseName: 120,
  caseCode: 4000,
  notes: 800,
  /** per-case sandbox wall clock for generated cases */
  caseTimeoutMs: 1000,
  errorSlice: 300,
} as const;

/** The recorded outcome of one generated case executed in the sandbox. */
export interface TestCaseOutcome {
  ok: boolean;
  result: string | null;
  error: { kind: string; message: string } | null;
  durationMs: number;
}

/** One validated, executed test case. */
export interface GeneratedTestCase {
  name: string;
  code: string;
  outcome: TestCaseOutcome;
}

/** A validated, stored test suite (artifact kind "tests", JSON content). */
export interface TestSuiteDocument {
  /** the target file the model was asked about, or null for the whole snapshot */
  target: string | null;
  cases: GeneratedTestCase[];
  notes: string;
  focus?: string;
  /** snapshot honesty: what the model actually saw */
  files: { total: number; included: number; truncated: number; skipped: number };
  createdAt: string;
}

export interface GenerateTestsInput {
  target?: unknown;
  focus?: unknown;
}

export interface TestSuiteReport {
  artifact: { id: number; name: string; kind: 'tests'; version: number; createdAt: string };
  suite: TestSuiteDocument;
  context: { totalFiles: number; includedFiles: number; truncatedFiles: number; skippedFiles: number };
  execution: { casesRun: number; casesOk: number; casesFailed: number };
  completion: { provider: string; model: string; tokensIn: number; tokensOut: number; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

/**
 * The strict JSON-outline prompt: self-contained, import-free cases with
 * inlined logic, failing by throwing — the shape the sandbox can execute.
 */
export function buildTestgenPrompt(snapshot: RepositorySnapshot, target: string | null, focus: string, language: 'ar' | 'en'): string {
  const lines: string[] = [];
  if (language === 'en') {
    lines.push('You are an expert software engineer writing unit tests for a code repository.');
    lines.push('Below are capped snapshots of the repository files (extracted text only; long files may be truncated — a marker says so).');
    lines.push(target ? `Write test cases for the file "${target}".` : 'Write test cases for the repository as a whole.');
    if (focus) lines.push(`Focus on: ${focus}`);
    lines.push('Return valid JSON only, with exactly this shape:');
    lines.push('{ "target": string | null, "cases": [ { "name": string, "code": string } ], "notes": string }');
    lines.push('Hard constraints on every case "code" — the code runs in an isolated context with NO module system:');
    lines.push(`- self-contained JavaScript only: no imports (import/require), no top-level await, no file/network/process access;`);
    lines.push(`- INLINE the logic under test by quoting it from the snapshot (the runner cannot load your files), and assert expectations;`);
    lines.push(`- make failures explicit: throw new Error("...") when an expectation is not met;`);
    lines.push(`- synchronous code only.`);
    lines.push(`Caps: ≤ ${TESTGEN_LIMITS.cases} cases, name ≤ ${TESTGEN_LIMITS.caseName} chars, code ≤ ${TESTGEN_LIMITS.caseCode} chars per case, notes ≤ ${TESTGEN_LIMITS.notes} chars.`);
    lines.push('Base the inlined logic strictly on the snapshot; say so in the notes when the snapshot is too small to test something.');
    lines.push(`Repository files (including ${snapshot.includedFiles} of ${snapshot.totalFiles}; ${snapshot.truncatedFiles} truncated, ${snapshot.skippedFiles} skipped):`);
  } else {
    lines.push('أنت مهندس برمجيات خبير تكتب اختبارات وحدة لمستودع كود.');
    lines.push('أمامك لقطات مقتطعة من ملفات المستودع (النص المستخرج فقط؛ الملفات الطويلة قد تُقتطع — وسيظهر علامة تقطيع).');
    lines.push(target ? `اكتب حالات اختبار للملف «${target}».` : 'اكتب حالات اختبار للمستودع كاملاً.');
    if (focus) lines.push(`ركّز على: ${focus}`);
    lines.push('أعد JSON صالحاً فقط، بالبنية التالية حصراً:');
    lines.push('{ "target": نص أو null, "cases": [ { "name": نص, "code": نص } ], "notes": نص }');
    lines.push('قيود صارمة على «code» لكل حالة — الكود يُنفَّذ في سياق معزول بلا نظام وحدات:');
    lines.push('- جافاسكربت مكتفية ذاتياً: بلا استيرادات (import/require)، بلا await بالمستوى الأعلى، بلا وصول لملفات أو شبكة أو نظام؛');
    lines.push('- انسخ المنطق المختبر داخل الحالة نفسها نقلاً عن اللقطة (لا يستطيع المنفّذ تحميل ملفاتك)، ثم أكد التوقعات؛');
    lines.push('- اجعل الفشل صريحاً: ارمِ new Error("...") عند خلاف التوقع؛');
    lines.push('- كود متزامن فقط.');
    lines.push(`الحدود: حتى ${TESTGEN_LIMITS.cases} حالة، الاسم حتى ${TESTGEN_LIMITS.caseName} حرفاً، الكود حتى ${TESTGEN_LIMITS.caseCode} حرفاً للحالة، والملاحظات حتى ${TESTGEN_LIMITS.notes} حرفاً.`);
    lines.push('اجعل المنطق المنسوخ مطابقاً للقطة حرفياً، وصرّح في الملاحظات إذا كانت اللقطة أصغر من أن تسمح باختبار شيء.');
    lines.push(`ملفات المستودع (مضمّن ${snapshot.includedFiles} من ${snapshot.totalFiles}؛ مقتطع ${snapshot.truncatedFiles}، متخطًى ${snapshot.skippedFiles}):`);
  }
  for (const f of snapshot.files) {
    lines.push('');
    lines.push(`### ${f.name} (${f.mime}, ${f.size} bytes, ${f.chars} chars)${f.truncated ? (language === 'en' ? ' [TRUNCATED]' : ' [مقتطع]') : ''}`);
    lines.push('```text');
    lines.push(f.text || (language === 'en' ? '(no extracted text)' : '(لا يوجد نص مستخرج)'));
    lines.push('```');
  }
  return lines.join('\n');
}

/* ---------- validation + execution (model output → TestSuiteDocument) ---------- */

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function trimTo(v: string, max: number): string {
  return v.trim().slice(0, max);
}

function structuralError(detail: string): HttpError {
  return new HttpError(502, `The model did not return a valid test suite (${detail}). Check the configured model provider and retry.`);
}

/** Execute one generated case in the tranche-1 sandbox and record its outcome. */
function executeCase(code: string): TestCaseOutcome {
  const out = runSandboxedCode(code, TESTGEN_LIMITS.caseTimeoutMs);
  return {
    ok: out.ok,
    result: out.result,
    error: out.error ? { kind: out.error.kind, message: out.error.message.slice(0, TESTGEN_LIMITS.errorSlice) } : null,
    durationMs: out.durationMs,
  };
}

/**
 * Validate parsed model output, then execute every case in the sandbox. A
 * non-object answer or a case list with nothing usable fails with an honest
 * 502; individual cases without a name or code are dropped rather than
 * invented, and the remaining ones run with their outcomes recorded as-is —
 * a failing or broken generated case is reported, never hidden.
 */
export function validateTestSuiteDocument(
  raw: unknown,
  target: string | null,
  focus: string,
  snapshot: RepositorySnapshot
): TestSuiteDocument {
  const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!obj) throw structuralError('the answer is not a JSON object');
  const rawCases = Array.isArray(obj.cases) ? obj.cases : null;
  if (!rawCases || rawCases.length === 0) throw structuralError('no cases');

  const cases: GeneratedTestCase[] = [];
  for (const c of rawCases) {
    const co = typeof c === 'object' && c !== null ? (c as Record<string, unknown>) : null;
    if (!co) continue;
    const name = trimTo(asString(co.name) ?? '', TESTGEN_LIMITS.caseName);
    const code = asString(co.code) ?? '';
    if (!name || !code.trim()) continue; // a case without a name or code carries nothing — dropped, not invented
    const clipped = code.slice(0, TESTGEN_LIMITS.caseCode);
    cases.push({ name, code: clipped, outcome: executeCase(clipped) });
    if (cases.length >= TESTGEN_LIMITS.cases) break;
  }
  if (cases.length === 0) throw structuralError('no usable cases (every case lacked a name or code)');

  const suite: TestSuiteDocument = {
    target: target !== null ? trimTo(target, TESTGEN_LIMITS.target) : null,
    cases,
    notes: trimTo(asString(obj.notes) ?? '', TESTGEN_LIMITS.notes),
    files: {
      total: snapshot.totalFiles,
      included: snapshot.includedFiles,
      truncated: snapshot.truncatedFiles,
      skipped: snapshot.skippedFiles,
    },
    createdAt: new Date().toISOString(),
  };
  if (focus) suite.focus = focus;
  return suite;
}

/** Generate a test suite for a project's uploaded files, execute it, and store it. */
export async function generateProjectTests(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  input: GenerateTestsInput,
  language: Language = 'ar'
): Promise<TestSuiteReport> {
  const genLanguage: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';

  let target: string | null = null;
  if (input.target !== undefined && input.target !== null && input.target !== '') {
    if (typeof input.target !== 'string') throw new HttpError(400, 'target must be a string');
    target = input.target.trim();
    if (target.length > TESTGEN_LIMITS.target) {
      throw new HttpError(400, `target must be at most ${TESTGEN_LIMITS.target} characters`);
    }
    const file = await db.get<{ id: number }>('SELECT id FROM files WHERE project_id = ? AND name = ?', [projectId, target]);
    if (!file) throw new HttpError(400, `unknown target file "${target}" — it must be one of the project's files`);
  }

  let focus = '';
  if (input.focus !== undefined && input.focus !== null) {
    if (typeof input.focus !== 'string') throw new HttpError(400, 'focus must be a string');
    if (input.focus.length > TESTGEN_LIMITS.focus) {
      throw new HttpError(400, `focus must be at most ${TESTGEN_LIMITS.focus} characters`);
    }
    focus = input.focus.trim();
  }

  const snapshot = await buildRepositorySnapshot(db, projectId);
  if (snapshot.totalFiles === 0) {
    throw new HttpError(400, 'no files to test — upload repository files to the project first');
  }

  const prompt = buildTestgenPrompt(snapshot, target, focus, genLanguage);
  const completion = await gateway.complete({
    messages: [{ role: 'user', content: prompt }],
    taskKind: 'coding',
    language: genLanguage,
    responseFormat: 'json',
    maxTokens: 3000,
  });

  const suite = validateTestSuiteDocument(extractJson(completion.text), target, focus, snapshot);
  const casesOk = suite.cases.filter((c) => c.outcome.ok).length;

  const name = (target ? `اختبارات ${target}` : 'اختبارات المستودع').slice(0, 60);
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'tests', name, JSON.stringify(suite)]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, JSON.stringify(suite), `${suite.cases.length} cases (${casesOk} ok) for ${target || 'repository'} via ${completion.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [userId, completion.provider, completion.model, 'test_generation', completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'tests.generate',
    `project ${projectId}: ${suite.cases.length} cases (${casesOk} ok) for ${target || 'repository'} ` +
      `from ${snapshot.includedFiles}/${snapshot.totalFiles} files via ${completion.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: budgetWarnings(statuses, language) };

  return {
    artifact: { id: res.id, name, kind: 'tests', version: 1, createdAt: suite.createdAt },
    suite,
    context: {
      totalFiles: snapshot.totalFiles,
      includedFiles: snapshot.includedFiles,
      truncatedFiles: snapshot.truncatedFiles,
      skippedFiles: snapshot.skippedFiles,
    },
    execution: { casesRun: suite.cases.length, casesOk, casesFailed: suite.cases.length - casesOk },
    completion: {
      provider: completion.provider,
      model: completion.model,
      tokensIn: completion.tokensIn,
      tokensOut: completion.tokensOut,
      costCredits: completion.costCredits,
      latencyMs: completion.latencyMs,
    },
    budget,
  };
}

/** List a project's stored test suites without loading their JSON content. */
export async function listProjectTestSuites(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; name: string; version: number; created_at: string; updated_at: string }>> {
  return db.all(
    'SELECT id, name, version, created_at, updated_at FROM artifacts WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC',
    [projectId, 'tests']
  );
}
