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
