import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import { extractJson } from '../gateway/util.js';
import { budgetStatus, budgetWarnings, BudgetSummary } from '../budget.js';
import { Language } from '../language.js';

/**
 * Development Studio service (Phase 5, tranche 2): model-driven repository
 * analysis over the files uploaded to a project.
 *
 * The "repository" here is honest about what it is: the text extracted from
 * the project's uploaded files (the files tab), nothing else. The service
 * builds a capped snapshot of those files, asks the model gateway for a
 * structured analysis (JSON), validates the answer structurally, and stores
 * it as a project artifact of kind "analysis" — the same storage pattern as
 * decks and images. The completion is recorded as a `usage_events` row
 * (task_kind "repository_analysis") so usage summaries and budget warnings
 * cover it with no special case, plus a `repo.analyze` audit row.
 *
 * Honest limitations, documented rather than hidden:
 * - Analysis needs a capable external provider: the local economy engine's
 *   JSON envelope does not match the analysis structure, so an unconfigured
 *   deployment fails with a clear 502 instead of fabricating an analysis
 *   (the same no-fallback policy as decks and images).
 * - Context is capped and the caps are reported: at most `maxFiles` files,
 *   `perFileChars` per file and `maxSnapshotChars` overall — truncated and
 *   skipped files are counted in the report and stored with the analysis,
 *   never silently hidden.
 * - Files are analyzed through their extracted text only: binary formats
 *   lose fidelity at the extraction step, and file *contents* beyond the
 *   snapshot are simply not seen by the model.
 * - The analysis is advisory prose from a model: structural validation
 *   checks the shape, not the technical accuracy of the findings.
 */

/** Content caps for the snapshot, the prompt and the validated analysis. */
export const ANALYSIS_LIMITS = {
  /** focus question, optional */
  focus: 1000,
  /** files included in one snapshot */
  maxFiles: 40,
  /** extracted text per file included in the snapshot */
  perFileChars: 6000,
  /** total snapshot budget (extracted text of all files combined) */
  maxSnapshotChars: 60000,
  summary: 600,
  languages: 8,
  languageLength: 40,
  stack: 10,
  stackLength: 60,
  findings: 12,
  severity: 16,
  area: 60,
  description: 800,
  suggestion: 600,
  suggestions: 8,
  suggestionLength: 400,
} as const;

/** One finding of a validated analysis (severity normalized to these three). */
export interface AnalysisFinding {
  severity: 'info' | 'warning' | 'critical';
  area: string;
  description: string;
  suggestion?: string;
}

/** A validated, stored repository analysis (artifact kind "analysis", JSON content). */
export interface RepositoryAnalysis {
  summary: string;
  languages: string[];
  stack: string[];
  findings: AnalysisFinding[];
  suggestions: string[];
  /** the focus question, when one was given */
  focus?: string;
  /** snapshot honesty: what the model actually saw */
  files: { total: number; included: number; truncated: number; skipped: number };
  createdAt: string;
}

/** One capped file of the snapshot sent to the model. */
export interface SnapshotFile {
  id: number;
  name: string;
  mime: string;
  size: number;
  chars: number;
  text: string;
  truncated: boolean;
}

/** The capped repository snapshot (files + honest counts). */
export interface RepositorySnapshot {
  files: SnapshotFile[];
  totalFiles: number;
  includedFiles: number;
  truncatedFiles: number;
  skippedFiles: number;
  snapshotChars: number;
}

export interface AnalyzeRepositoryInput {
  focus?: unknown;
}

export interface AnalysisReport {
  artifact: { id: number; name: string; kind: 'analysis'; version: number; createdAt: string };
  analysis: RepositoryAnalysis;
  context: { totalFiles: number; includedFiles: number; truncatedFiles: number; skippedFiles: number };
  completion: { provider: string; model: string; tokensIn: number; tokensOut: number; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

interface FileRow {
  id: number;
  name: string;
  mime: string;
  size: number;
  content_text: string;
}

/**
 * Build the capped repository snapshot: up to `maxFiles` files ordered by
 * name, each trimmed to `perFileChars`, within a total budget of
 * `maxSnapshotChars`. Truncation and skipping are counted, never hidden.
 */
export async function buildRepositorySnapshot(db: DataStore, projectId: number): Promise<RepositorySnapshot> {
  const rows = await db.all<FileRow>(
    'SELECT id, name, mime, size, content_text FROM files WHERE project_id = ? ORDER BY name, id',
    [projectId]
  );
  const files: SnapshotFile[] = [];
  let budget = ANALYSIS_LIMITS.maxSnapshotChars;
  let truncatedFiles = 0;
  let skippedFiles = 0;
  for (const row of rows) {
    if (files.length >= ANALYSIS_LIMITS.maxFiles || budget <= 0) {
      skippedFiles = rows.length - files.length;
      break;
    }
    const full = row.content_text ?? '';
    const take = Math.min(full.length, ANALYSIS_LIMITS.perFileChars, budget);
    const truncated = take < full.length;
    if (truncated) truncatedFiles++;
    files.push({
      id: row.id,
      name: row.name,
      mime: row.mime,
      size: row.size,
      chars: full.length,
      text: full.slice(0, take),
      truncated,
    });
    budget -= take;
  }
  return {
    files,
    totalFiles: rows.length,
    includedFiles: files.length,
    truncatedFiles,
    skippedFiles,
    snapshotChars: ANALYSIS_LIMITS.maxSnapshotChars - budget,
  };
}

/**
 * The strict JSON-outline prompt, in the request's language, topped by the
 * file snapshot with per-file truncation markers and the documented caps.
 */
export function buildAnalysisPrompt(snapshot: RepositorySnapshot, focus: string, language: 'ar' | 'en'): string {
  const lines: string[] = [];
  if (language === 'en') {
    lines.push('You are an expert software engineer reviewing a code repository.');
    lines.push('Below are capped snapshots of the repository files (extracted text only; long files may be truncated — a marker says so).');
    if (focus) lines.push(`Focus the analysis on: ${focus}`);
    lines.push('Write an honest, technical analysis in clear English. Return valid JSON only, with exactly this shape:');
    lines.push('{ "summary": string, "languages": string[], "stack": string[], "findings": [{ "severity": "info" | "warning" | "critical", "area": string, "description": string, "suggestion": string }], "suggestions": string[] }');
    lines.push(`Caps (anything longer is trimmed): summary ≤ ${ANALYSIS_LIMITS.summary} chars, ≤ ${ANALYSIS_LIMITS.languages} languages, ≤ ${ANALYSIS_LIMITS.stack} stack items, ≤ ${ANALYSIS_LIMITS.findings} findings (description ≤ ${ANALYSIS_LIMITS.description}, suggestion ≤ ${ANALYSIS_LIMITS.suggestion}), ≤ ${ANALYSIS_LIMITS.suggestions} suggestions of ≤ ${ANALYSIS_LIMITS.suggestionLength} chars each.`);
    lines.push('Base every statement on the provided files only; say so explicitly when the snapshot is too small to conclude something.');
    lines.push(`Repository files (including ${snapshot.includedFiles} of ${snapshot.totalFiles}; ${snapshot.truncatedFiles} truncated, ${snapshot.skippedFiles} skipped):`);
  } else {
    lines.push('أنت مهندس برمجيات خبير تراجع مستودع كود.');
    lines.push('أمامك لقطات مقتطعة من ملفات المستودع (النص المستخرج فقط؛ الملفات الطويلة قد تُقتطع — وسيظهر علامة تقطيع).');
    if (focus) lines.push(`ركّز التحليل على: ${focus}`);
    lines.push('اكتب تحليلاً تقنياً صادقاً بالعربية الفصيحة. أعد JSON صالحاً فقط، بالبنية التالية حصراً:');
    lines.push('{ "summary": نص, "languages": [نص], "stack": [نص], "findings": [{ "severity": "info" أو "warning" أو "critical", "area": نص, "description": نص, "suggestion": نص }], "suggestions": [نص] }');
    lines.push(`الحدود (ما يتجاوزها يُقتطع): الملخص حتى ${ANALYSIS_LIMITS.summary} حرفاً، حتى ${ANALYSIS_LIMITS.languages} لغات، حتى ${ANALYSIS_LIMITS.stack} عناصر تقنيات، حتى ${ANALYSIS_LIMITS.findings} ملاحظة (الوصف حتى ${ANALYSIS_LIMITS.description} والاقتراح حتى ${ANALYSIS_LIMITS.suggestion})، حتى ${ANALYSIS_LIMITS.suggestions} اقتراحات كل واحد حتى ${ANALYSIS_LIMITS.suggestionLength} حرفاً.`);
    lines.push('بَرِّر كل عبارة بالملفات المعطاة فقط، وصرّح بذلك إذا كانت اللقطة أصغر من أن تسمح باستنتاج.');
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

/* ---------- validation (model output → RepositoryAnalysis) ---------- */

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function trimTo(v: string, max: number): string {
  return v.trim().slice(0, max);
}

function structuralError(detail: string): HttpError {
  return new HttpError(502, `The model did not return a valid repository analysis (${detail}). Check the configured model provider and retry.`);
}

/**
 * Validate parsed model output against the analysis structure. A missing
 * summary or a non-object answer fails honestly with a 502; everything
 * else (over-length, unknown severity, findings without a description,
 * extra items) is normalized to the documented caps, mirroring the deck
 * validator's policy: trim, don't reject.
 */
export function validateAnalysisDocument(
  raw: unknown,
  focus: string,
  snapshot: RepositorySnapshot
): RepositoryAnalysis {
  const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!obj) throw structuralError('the answer is not a JSON object');
  const summary = trimTo(asString(obj.summary) ?? '', ANALYSIS_LIMITS.summary);
  if (!summary) throw structuralError('no summary');

  const languages: string[] = [];
  for (const l of Array.isArray(obj.languages) ? obj.languages : []) {
    const item = trimTo(asString(l) ?? '', ANALYSIS_LIMITS.languageLength);
    if (item) languages.push(item);
    if (languages.length >= ANALYSIS_LIMITS.languages) break;
  }
  const stack: string[] = [];
  for (const s of Array.isArray(obj.stack) ? obj.stack : []) {
    const item = trimTo(asString(s) ?? '', ANALYSIS_LIMITS.stackLength);
    if (item) stack.push(item);
    if (stack.length >= ANALYSIS_LIMITS.stack) break;
  }
  const findings: AnalysisFinding[] = [];
  for (const f of Array.isArray(obj.findings) ? obj.findings : []) {
    const fo = typeof f === 'object' && f !== null ? (f as Record<string, unknown>) : null;
    if (!fo) continue;
    const description = trimTo(asString(fo.description) ?? '', ANALYSIS_LIMITS.description);
    if (!description) continue; // a finding with no description carries nothing — dropped, not fabricated
    const rawSeverity = trimTo(asString(fo.severity) ?? '', ANALYSIS_LIMITS.severity);
    const severity: AnalysisFinding['severity'] =
      rawSeverity === 'warning' || rawSeverity === 'critical' ? rawSeverity : 'info';
    const finding: AnalysisFinding = {
      severity,
      area: trimTo(asString(fo.area) ?? '', ANALYSIS_LIMITS.area),
      description,
    };
    const suggestion = trimTo(asString(fo.suggestion) ?? '', ANALYSIS_LIMITS.suggestion);
    if (suggestion) finding.suggestion = suggestion;
    findings.push(finding);
    if (findings.length >= ANALYSIS_LIMITS.findings) break;
  }
  const suggestions: string[] = [];
  for (const s of Array.isArray(obj.suggestions) ? obj.suggestions : []) {
    const item = trimTo(asString(s) ?? '', ANALYSIS_LIMITS.suggestionLength);
    if (item) suggestions.push(item);
    if (suggestions.length >= ANALYSIS_LIMITS.suggestions) break;
  }

  const analysis: RepositoryAnalysis = {
    summary,
    languages,
    stack,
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
  if (focus) analysis.focus = focus;
  return analysis;
}

/** Analyze a project's uploaded files with the model gateway, and store the result. */
export async function analyzeRepository(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  input: AnalyzeRepositoryInput,
  language: Language = 'ar'
): Promise<AnalysisReport> {
  const analysisLanguage: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';
  let focus = '';
  if (input.focus !== undefined && input.focus !== null) {
    if (typeof input.focus !== 'string') throw new HttpError(400, 'focus must be a string');
    focus = input.focus.trim().slice(0, ANALYSIS_LIMITS.focus);
    if (input.focus.length > ANALYSIS_LIMITS.focus) {
      throw new HttpError(400, `focus must be at most ${ANALYSIS_LIMITS.focus} characters`);
    }
  }

  const snapshot = await buildRepositorySnapshot(db, projectId);
  if (snapshot.totalFiles === 0) {
    throw new HttpError(400, 'no files to analyze — upload repository files to the project first');
  }

  const prompt = buildAnalysisPrompt(snapshot, focus, analysisLanguage);
  const completion = await gateway.complete({
    messages: [{ role: 'user', content: prompt }],
    taskKind: 'analysis',
    language: analysisLanguage,
    responseFormat: 'json',
    maxTokens: 2500,
  });

  const analysis = validateAnalysisDocument(extractJson(completion.text), focus, snapshot);

  const name = analysis.summary.replace(/\s+/g, ' ').slice(0, 60) || `analysis-${Date.now()}`;
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'analysis', name, JSON.stringify(analysis)]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, JSON.stringify(analysis), `analyzed ${snapshot.includedFiles}/${snapshot.totalFiles} files via ${completion.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [userId, completion.provider, completion.model, 'repository_analysis', completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'repo.analyze',
    `project ${projectId}: ${snapshot.includedFiles}/${snapshot.totalFiles} files ` +
      `(${snapshot.truncatedFiles} truncated, ${snapshot.skippedFiles} skipped) via ${completion.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: budgetWarnings(statuses, language) };

  return {
    artifact: { id: res.id, name, kind: 'analysis', version: 1, createdAt: analysis.createdAt },
    analysis,
    context: {
      totalFiles: snapshot.totalFiles,
      includedFiles: snapshot.includedFiles,
      truncatedFiles: snapshot.truncatedFiles,
      skippedFiles: snapshot.skippedFiles,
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

/** List a project's stored analyses without loading their JSON content. */
export async function listProjectAnalyses(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; name: string; version: number; created_at: string; updated_at: string }>> {
  return db.all(
    'SELECT id, name, version, created_at, updated_at FROM artifacts WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC',
    [projectId, 'analysis']
  );
}
