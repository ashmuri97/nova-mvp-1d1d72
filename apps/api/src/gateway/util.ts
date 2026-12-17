import { CompletionRequest, CompletionResult, ModelDescriptor, ModelInfo, RoutingProfile, TaskKind } from './types.js';

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const arabicChars = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const arabicRatio = arabicChars / text.length;
  const divisor = arabicRatio > 0.3 ? 2.4 : 3.8;
  return Math.max(1, Math.ceil(text.length / divisor));
}

export function makeDescriptor(provider: string, m: ModelInfo): ModelDescriptor {
  return {
    id: m.id,
    displayName: m.displayName,
    provider,
    capabilities: m.capabilities,
    quality: m.quality,
    speed: m.speed,
    costPer1kIn: m.costPer1kIn,
    costPer1kOut: m.costPer1kOut,
    languages: m.languages,
    enabled: m.isEnabled(),
  };
}

/**
 * Routing weights per profile (Phase 3). `cost` multiplies the summed
 * costPer1k(In+Out) penalty. `balanced` matches the previous default scoring
 * and `economy` matches the legacy preferCost behavior, so existing callers
 * keep identical ordering.
 */
export const PROFILE_WEIGHTS: Record<RoutingProfile, { quality: number; speed: number; cost: number }> = {
  quality: { quality: 0.7, speed: 0.1, cost: 1 },
  balanced: { quality: 0.55, speed: 0.25, cost: 2 },
  economy: { quality: 0.3, speed: 0.2, cost: 8 },
};

/**
 * Deterministic heuristic score for Multi-Model Evaluation (Phase 3, tranche 2).
 *
 * This is NOT a model-based judge: it measures observable, checkable signals
 * so the score is reproducible and cheap. Range is roughly -4..9:
 * - language match (0 or +2): the answer must be written in the requested language
 * - length adequacy (-1..+2): too-short answers are penalized, substantial ones rewarded
 * - structure (0..+2): headings / list markers indicate organized output
 * - JSON validity (-3 or +3): only when responseFormat === 'json'
 */
export function scoreCompletion(result: CompletionResult, req: CompletionRequest): number {
  let score = 0;
  const text = result.text ?? '';

  // Language match
  if (req.language === 'ar') {
    const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
    if (text.length > 0 && arabic / text.length > 0.15) score += 2;
  } else if (req.language === 'en') {
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    if (text.length > 0 && latin / text.length > 0.3) score += 2;
  } else {
    if (text.trim().length > 0) score += 2;
  }

  // Length adequacy
  const chars = text.trim().length;
  if (chars >= 200) score += 2;
  else if (chars >= 60) score += 1;
  else score -= 1;

  // Structure: Markdown headings, bullets or numbered items
  const structural = (text.match(/(^|\n)\s*(?:[-*#]|\d+[.)])\s/g) || []).length;
  if (structural >= 3) score += 2;
  else if (structural >= 1) score += 1;

  // Structured output when requested
  if (req.responseFormat === 'json') {
    score += extractJson(text) === undefined ? -3 : 3;
  }

  return score;
}

/**
 * Extract the first JSON value from a model response: understands fenced
 * ```json blocks, raw objects/arrays (possibly surrounded by prose), and
 * returns undefined when nothing parseable is found.
 */
export function extractJson(text: string): unknown {
  if (!text) return undefined;
  let candidate = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
  if (fence) candidate = fence[1].trim();
  try {
    return JSON.parse(candidate);
  } catch {
    // fall through to balanced-bracket scan
  }
  const start = candidate.search(/[{[]/);
  if (start === -1) return undefined;
  const open = candidate[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}
