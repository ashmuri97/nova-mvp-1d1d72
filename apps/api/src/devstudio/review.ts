import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import { extractJson } from '../gateway/util.js';
import { budgetStatus, budgetWarnings, BudgetSummary } from '../budget.js';
import { Language } from '../language.js';
import { buildRepositorySnapshot, RepositorySnapshot } from './analysis.js';

/**
 * Development Studio service (Phase 5, tranche 4): the code review agent.
 *
 * A model-driven review of the files uploaded to a project, run with an
 * explicit perspective mandate (general, security, performance or
 * maintainability) over the same capped snapshot as repository analysis.
 * The review returns a verdict (approve / request_changes / comment), a
 * summary, and findings that must each QUOTE the snapshot verbatim — and
 * the service verifies every quote mechanically (a substring check against
 * the snapshot) before storing it: a quote that cannot be found is kept and
 * flagged `quoteVerified: false`, never silently dropped, so a fabricated
 * citation is always visible for what it is.
 *
 * The review is stored as a project artifact of kind "review", accounted as
 * a `usage_events` row (task_kind "code_review") plus a `review.run` audit
 * row.
 *
 * Honest limitations, documented rather than hidden:
 * - "Agent" here honestly means a single-pass model review with a
 *   perspective mandate — NOT the Phase 6 agent runtime (roles, permissions,
 *   step/cost budgets, human approval gates are not built and not claimed).
 * - The review sees only the capped snapshot of extracted text; the same
 *   included/truncated/skipped counts ride the prompt, the report and the
 *   stored artifact (a capped review never presents itself as complete).
 * - Quote verification proves the cited text exists in the snapshot — not
 *   that the finding drawn from it is correct. The verdict and the findings
 *   are the model's opinion; structural validation checks the shape only.
 * - An unconfigured deployment answers a clear 502 instead of fabricating a
 *   review (the same no-fallback policy as decks, analysis and tests).
 */

/** Content caps for the prompt and the validated review. */
export const REVIEW_LIMITS = {
  target: 200,
  focus: 1000,
  summary: 600,
  findings: 16,
  severity: 16,
  area: 60,
  quote: 300,
  description: 800,
  suggestion: 600,
  suggestions: 8,
  suggestionLength: 400,
} as const;

/** The review perspectives, each with an explicit mandate. */
export type ReviewPerspective = 'general' | 'security' | 'performance' | 'maintainability';

/** The review verdicts. */
export type ReviewVerdict = 'approve' | 'request_changes' | 'comment';

/** One validated finding with its mechanically verified quote. */
export interface ReviewFinding {
  severity: 'info' | 'warning' | 'critical';
  area: string;
  /** verbatim text the model cited from the snapshot */
  quote: string;
  /** whether the quote was mechanically found in the snapshot */
  quoteVerified: boolean;
  /** the file the quote was found in (null when unverified) */
  quoteFile: string | null;
  description: string;
  suggestion?: string;
}

/** A validated, stored code review (artifact kind "review", JSON content). */
export interface CodeReviewDocument {
  verdict: ReviewVerdict;
  summary: string;
  perspective: ReviewPerspective;
  target: string | null;
  findings: ReviewFinding[];
  suggestions: string[];
  focus?: string;
  /** snapshot honesty: what the model actually saw */
  files: { total: number; included: number; truncated: number; skipped: number };
  createdAt: string;
}

export interface ReviewCodeInput {
  target?: unknown;
  perspective?: unknown;
  focus?: unknown;
}

export interface CodeReviewReport {
  artifact: { id: number; name: string; kind: 'review'; version: number; createdAt: string };
  review: CodeReviewDocument;
  context: { totalFiles: number; includedFiles: number; truncatedFiles: number; skippedFiles: number };
  verification: { findingsTotal: number; quotesVerified: number; quotesUnverified: number };
  completion: { provider: string; model: string; tokensIn: number; tokensOut: number; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

/** The mandate text per perspective, in the request's language. */
function perspectiveMandate(perspective: ReviewPerspective, language: 'ar' | 'en'): string {
  if (language === 'en') {
    switch (perspective) {
      case 'security': return 'Focus the review on security: inputs, injection, authorization, secrets, data leakage.';
      case 'performance': return 'Focus the review on performance: loops, algorithmic complexity, allocations, I/O.';
      case 'maintainability': return 'Focus the review on maintainability: naming, structure, duplication, clarity.';
      default: return 'Review the code from all angles: correctness, security, performance, maintainability.';
    }
  }
  switch (perspective) {
    case 'security': return 'ركّز المراجعة على الأمان: المدخلات، الحقن، الصلاحيات، الأسرار، تسريب البيانات.';
    case 'performance': return 'ركّز المراجعة على الأداء: الحلقات، التعقيد الحسابي، التخصيصات، الإدخال/الإخراج.';
    case 'maintainability': return 'ركّز المراجعة على قابلية الصيانة: التسمية، البنية، التكرار، الوضوح.';
    default: return 'راجع الكود من كل الجوانب: الصحة، الأمان، الأداء، قابلية الصيانة.';
  }
}

/**
 * The strict JSON-outline prompt: verdict + summary + findings, where every
 * finding MUST quote the snapshot verbatim (the quote is then mechanically
 * verified — a citation that is not in the snapshot is flagged, not kept as
 * fact).
 */
export function buildReviewPrompt(
  snapshot: RepositorySnapshot,
  perspective: ReviewPerspective,
  target: string | null,
  focus: string,
  language: 'ar' | 'en'
): string {
  const lines: string[] = [];
  if (language === 'en') {
    lines.push('You are an expert code reviewer reviewing a code repository.');
    lines.push(perspectiveMandate(perspective, 'en'));
    lines.push('Below are capped snapshots of the repository files (extracted text only; long files may be truncated — a marker says so).');
    lines.push(target ? `Review the file "${target}".` : 'Review the repository as a whole.');
    if (focus) lines.push(`Pay special attention to: ${focus}`);
    lines.push('Return valid JSON only, with exactly this shape:');
    lines.push('{ "verdict": "approve" | "request_changes" | "comment", "summary": string, "findings": [ { "severity": "info" | "warning" | "critical", "area": string, "quote": string, "description": string, "suggestion": string } ], "suggestions": string[] }');
    lines.push(`- "quote" is MANDATORY: cite the exact text from the snapshot that the finding refers to (≤ ${REVIEW_LIMITS.quote} chars, verbatim — it is verified mechanically; a fabricated quote is flagged, not trusted);`);
    lines.push(`- the verdict is yours: "approve" only when the code is genuinely acceptable under your mandate, otherwise "request_changes" (or "comment" for notes without blocking issues);`);
    lines.push(`Caps (anything longer is trimmed): summary ≤ ${REVIEW_LIMITS.summary} chars, ≤ ${REVIEW_LIMITS.findings} findings (description ≤ ${REVIEW_LIMITS.description}, suggestion ≤ ${REVIEW_LIMITS.suggestion}), ≤ ${REVIEW_LIMITS.suggestions} suggestions of ≤ ${REVIEW_LIMITS.suggestionLength} chars each.`);
    lines.push('Base every finding on the provided files only; say so in the summary when the snapshot is too small to conclude something.');
    lines.push(`Repository files (including ${snapshot.includedFiles} of ${snapshot.totalFiles}; ${snapshot.truncatedFiles} truncated, ${snapshot.skippedFiles} skipped):`);
  } else {
    lines.push('أنت مراجع كود خبير تراجع مستودع كود.');
    lines.push(perspectiveMandate(perspective, 'ar'));
    lines.push('أمامك لقطات مقتطعة من ملفات المستودع (النص المستخرج فقط؛ الملفات الطويلة قد تُقتطع — وسيظهر علامة تقطيع).');
    lines.push(target ? `راجع الملف «${target}».` : 'راجع المستودع كاملاً.');
    if (focus) lines.push(`اهتم خاصة بـ: ${focus}`);
    lines.push('أعد JSON صالحاً فقط، بالبنية التالية حصراً:');
    lines.push('{ "verdict": "approve" أو "request_changes" أو "comment", "summary": نص, "findings": [ { "severity": "info" أو "warning" أو "critical", "area": نص, "quote": نص, "description": نص, "suggestion": نص } ], "suggestions": [نص] }');
    lines.push(`- «quote» إلزامية: اقتبس النص الحرفي من اللقطة الذي تشير إليه الملاحظة (≤ ${REVIEW_LIMITS.quote} حرفاً، حرفياً — يُتحقق منها آلياً؛ الاقتباس المفبرك يُعلَّم ولا يُوثَّق)؛`);
    lines.push(`- الحكم لك: «approve» فقط إذا كان الكود مقبولاً فعلاً وفق تفويضك، وإلا «request_changes» (أو «comment» لملاحظات غير مانعة)؛`);
    lines.push(`الحدود (ما يتجاوزها يُقتطع): الملخص حتى ${REVIEW_LIMITS.summary} حرفاً، حتى ${REVIEW_LIMITS.findings} ملاحظة (الوصف حتى ${REVIEW_LIMITS.description} والاقتراح حتى ${REVIEW_LIMITS.suggestion})، حتى ${REVIEW_LIMITS.suggestions} اقتراحات كل واحد حتى ${REVIEW_LIMITS.suggestionLength} حرفاً.`);
    lines.push('بَرِّر كل ملاحظة بالملفات المعطاة فقط، وصرّح في الملخص إذا كانت اللقطة أصغر من أن تسمح باستنتاج.');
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

/* ---------- quote verification + validation ---------- */

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function trimTo(v: string, max: number): string {
  return v.trim().slice(0, max);
}

function structuralError(detail: string): HttpError {
  return new HttpError(502, `The model did not return a valid code review (${detail}). Check the configured model provider and retry.`);
}

/**
 * Verify that a finding's quote exists verbatim in the snapshot. Returns the
 * name of the file containing it, or null when the quote cannot be found —
 * the finding is then kept and flagged, never dropped.
 */
export function verifyQuote(snapshot: RepositorySnapshot, quote: string): string | null {
  const needle = quote.trim();
  if (!needle) return null;
  for (const f of snapshot.files) {
    if (f.text.includes(needle)) return f.name;
  }
  return null;
}

/**
 * Validate parsed model output: a non-object answer, a missing summary or an
 * unknown verdict fails with an honest 502. Findings without a quote or a
 * description are dropped rather than invented; every kept finding's quote
 * is mechanically verified and the outcome recorded honestly.
 */
export function validateReviewDocument(
  raw: unknown,
  perspective: ReviewPerspective,
  target: string | null,
  focus: string,
  snapshot: RepositorySnapshot
): CodeReviewDocument {
  const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!obj) throw structuralError('the answer is not a JSON object');
  const summary = trimTo(asString(obj.summary) ?? '', REVIEW_LIMITS.summary);
  if (!summary) throw structuralError('no summary');
  const rawVerdict = trimTo(asString(obj.verdict) ?? '', REVIEW_LIMITS.severity);
  if (rawVerdict !== 'approve' && rawVerdict !== 'request_changes' && rawVerdict !== 'comment') {
    throw structuralError(`unknown verdict "${rawVerdict}"`);
  }
  const verdict = rawVerdict as ReviewVerdict;

  const findings: ReviewFinding[] = [];
  for (const f of Array.isArray(obj.findings) ? obj.findings : []) {
    const fo = typeof f === 'object' && f !== null ? (f as Record<string, unknown>) : null;
    if (!fo) continue;
    const quote = trimTo(asString(fo.quote) ?? '', REVIEW_LIMITS.quote);
    const description = trimTo(asString(fo.description) ?? '', REVIEW_LIMITS.description);
    if (!quote || !description) continue; // a finding that cites or says nothing is dropped, not invented
    const quoteFile = verifyQuote(snapshot, quote);
    const rawSeverity = trimTo(asString(fo.severity) ?? '', REVIEW_LIMITS.severity);
    const severity: ReviewFinding['severity'] =
      rawSeverity === 'warning' || rawSeverity === 'critical' ? rawSeverity : 'info';
    const finding: ReviewFinding = {
      severity,
      area: trimTo(asString(fo.area) ?? '', REVIEW_LIMITS.area),
      quote,
      quoteVerified: quoteFile !== null,
      quoteFile,
      description,
    };
    const suggestion = trimTo(asString(fo.suggestion) ?? '', REVIEW_LIMITS.suggestion);
    if (suggestion) finding.suggestion = suggestion;
    findings.push(finding);
    if (findings.length >= REVIEW_LIMITS.findings) break;
  }

  const suggestions: string[] = [];
  for (const s of Array.isArray(obj.suggestions) ? obj.suggestions : []) {
    const item = trimTo(asString(s) ?? '', REVIEW_LIMITS.suggestionLength);
    if (item) suggestions.push(item);
    if (suggestions.length >= REVIEW_LIMITS.suggestions) break;
  }

  const review: CodeReviewDocument = {
    verdict,
    summary,
    perspective,
    target: target !== null ? trimTo(target, REVIEW_LIMITS.target) : null,
    findings,
    suggestions,
    files: {
      total: snapshot.totalFiles,
      included: snapshot.includedFiles,
      truncated: snapshot.truncatedFiles,
      skipped: snapshot.skippedFiles,
    },
    createdAt: new Date().toISOString(),
  };
  if (focus) review.focus = focus;
  return review;
}

/** Review a project's uploaded files with the model gateway, and store the review. */
export async function reviewProjectCode(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  input: ReviewCodeInput,
  language: Language = 'ar'
): Promise<CodeReviewReport> {
  const reviewLanguage: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';

  let target: string | null = null;
  if (input.target !== undefined && input.target !== null && input.target !== '') {
    if (typeof input.target !== 'string') throw new HttpError(400, 'target must be a string');
    target = input.target.trim();
    if (target.length > REVIEW_LIMITS.target) {
      throw new HttpError(400, `target must be at most ${REVIEW_LIMITS.target} characters`);
    }
    const file = await db.get<{ id: number }>('SELECT id FROM files WHERE project_id = ? AND name = ?', [projectId, target]);
    if (!file) throw new HttpError(400, `unknown target file "${target}" — it must be one of the project's files`);
  }

  let perspective: ReviewPerspective = 'general';
  if (input.perspective !== undefined && input.perspective !== null && input.perspective !== '') {
    if (typeof input.perspective !== 'string') throw new HttpError(400, 'perspective must be a string');
    if (input.perspective !== 'general' && input.perspective !== 'security' &&
      input.perspective !== 'performance' && input.perspective !== 'maintainability') {
      throw new HttpError(400, 'perspective must be one of: general, security, performance, maintainability');
    }
    perspective = input.perspective as ReviewPerspective;
  }

  let focus = '';
  if (input.focus !== undefined && input.focus !== null) {
    if (typeof input.focus !== 'string') throw new HttpError(400, 'focus must be a string');
    if (input.focus.length > REVIEW_LIMITS.focus) {
      throw new HttpError(400, `focus must be at most ${REVIEW_LIMITS.focus} characters`);
    }
    focus = input.focus.trim();
  }

  const snapshot = await buildRepositorySnapshot(db, projectId);
  if (snapshot.totalFiles === 0) {
    throw new HttpError(400, 'no files to review — upload repository files to the project first');
  }

  const prompt = buildReviewPrompt(snapshot, perspective, target, focus, reviewLanguage);
  const completion = await gateway.complete({
    messages: [{ role: 'user', content: prompt }],
    taskKind: 'analysis',
    language: reviewLanguage,
    responseFormat: 'json',
    maxTokens: 2500,
  });

  const review = validateReviewDocument(extractJson(completion.text), perspective, target, focus, snapshot);
  const quotesVerified = review.findings.filter((f) => f.quoteVerified).length;

  const name = (target ? `مراجعة ${target}` : 'مراجعة المستودع').slice(0, 60);
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'review', name, JSON.stringify(review)]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, JSON.stringify(review), `${review.verdict} · ${review.findings.length} findings (${quotesVerified} verified quotes) via ${completion.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [userId, completion.provider, completion.model, 'code_review', completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'review.run',
    `project ${projectId}: ${review.verdict} · ${review.findings.length} findings (${quotesVerified} verified quotes) ` +
      `for ${target || 'repository'} [${perspective}] via ${completion.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: budgetWarnings(statuses, language) };

  return {
    artifact: { id: res.id, name, kind: 'review', version: 1, createdAt: review.createdAt },
    review,
    context: {
      totalFiles: snapshot.totalFiles,
      includedFiles: snapshot.includedFiles,
      truncatedFiles: snapshot.truncatedFiles,
      skippedFiles: snapshot.skippedFiles,
    },
    verification: {
      findingsTotal: review.findings.length,
      quotesVerified,
      quotesUnverified: review.findings.length - quotesVerified,
    },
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

/** List a project's stored code reviews without loading their JSON content. */
export async function listProjectReviews(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; name: string; version: number; created_at: string; updated_at: string }>> {
  return db.all(
    'SELECT id, name, version, created_at, updated_at FROM artifacts WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC',
    [projectId, 'review']
  );
}
