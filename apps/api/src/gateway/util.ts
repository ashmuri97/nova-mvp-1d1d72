import { CompletionRequest, CompletionResult, ModelDescriptor, ModelInfo, TaskKind } from './types.js';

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
