import { CompletionRequest, CompletionResult, ModelInfo } from './types.js';
import { estimateTokens } from './util.js';

/**
 * OpenAI-compatible chat-completions adapter. Enabled only when
 * NOVA_OPENAI_API_KEY (or OPENAI_API_KEY) is configured. The base URL and
 * model id are configurable so any compatible gateway can be registered
 * (self-hosted vLLM, Ollama OpenAI endpoint, commercial providers, ...).
 */
export function createOpenAiCompatibleModel(config: {
  providerId: string;
  modelId: string;
  displayName: string;
  quality: number;
  speed: number;
  costPer1kIn: number;
  costPer1kOut: number;
  baseUrl?: string;
  apiKey?: string;
  capabilities?: ModelInfo['capabilities'];
}): ModelInfo {
  const baseUrl = (config.baseUrl || process.env.NOVA_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const apiKey = config.apiKey || process.env.NOVA_OPENAI_API_KEY || process.env.OPENAI_API_KEY || '';
  const capabilities = config.capabilities || [
    'simple_qa', 'writing', 'analysis', 'planning', 'coding', 'data',
    'file_analysis', 'translation', 'education',
  ];

  return {
    id: config.modelId,
    displayName: config.displayName,
    capabilities,
    quality: config.quality,
    speed: config.speed,
    costPer1kIn: config.costPer1kIn,
    costPer1kOut: config.costPer1kOut,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => apiKey.length > 0,
    async complete(req: CompletionRequest): Promise<CompletionResult> {
      const started = Date.now();
      const tokensIn = req.messages.reduce((acc, m) => acc + estimateTokens(m.content), 0);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: config.modelId,
            messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
            max_tokens: req.maxTokens ?? 2048,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Provider HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const text = data.choices?.[0]?.message?.content ?? '';
        if (!text) throw new Error('Provider returned an empty completion');
        const realIn = data.usage?.prompt_tokens ?? tokensIn;
        const realOut = data.usage?.completion_tokens ?? estimateTokens(text);
        return {
          text,
          provider: config.providerId,
          model: config.modelId,
          tokensIn: realIn,
          tokensOut: realOut,
          costCredits:
            (realIn / 1000) * config.costPer1kIn + (realOut / 1000) * config.costPer1kOut,
          latencyMs: Date.now() - started,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
