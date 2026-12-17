import { ChatMessage, CompletionRequest, CompletionResult, HealthStatus, ModelInfo, ToolCall } from './types.js';
import { estimateTokens } from './util.js';
import { StreamCallback } from './streaming.js';

/**
 * Map an internal ChatMessage onto the OpenAI chat-completions wire format:
 * tool answers become role:"tool" with tool_call_id, and an assistant echo
 * of requested tool calls carries tool_calls.
 */
function toWireMessage(m: ChatMessage): Record<string, unknown> {
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.toolCallId, name: m.name, content: m.content };
  }
  if (m.toolCalls && m.toolCalls.length > 0) {
    return { role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c: ToolCall) => ({ id: c.id, type: c.type, function: c.function })) };
  }
  return { role: m.role, content: m.content };
}

/**
 * OpenAI-compatible chat-completions adapter. Enabled only when
 * NOVA_OPENAI_API_KEY (or OPENAI_API_KEY) is configured. The base URL and
 * model id are configurable so any compatible gateway can be registered
 * (self-hosted vLLM, Ollama OpenAI endpoint, commercial providers, ...).
 *
 * Implements complete(), streaming stream() (SSE) and a healthCheck() probe
 * (GET /models with a 5s timeout) for GET /api/models/health.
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

  function costOf(tokensIn: number, tokensOut: number): number {
    return (tokensIn / 1000) * config.costPer1kIn + (tokensOut / 1000) * config.costPer1kOut;
  }

  const model: ModelInfo = {
    id: config.modelId,
    displayName: config.displayName,
    capabilities,
    quality: config.quality,
    speed: config.speed,
    costPer1kIn: config.costPer1kIn,
    costPer1kOut: config.costPer1kOut,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => apiKey.length > 0,
    healthCheck: async (): Promise<HealthStatus> => {
      const started = Date.now();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        const res = await fetch(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: controller.signal,
        });
        return {
          ok: res.ok,
          latencyMs: Date.now() - started,
          detail: `HTTP ${res.status}`,
          checkedAt: new Date().toISOString(),
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          detail: err instanceof Error ? err.message : String(err),
          checkedAt: new Date().toISOString(),
        };
      } finally {
        clearTimeout(timeout);
      }
    },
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
            messages: req.messages.map((m) => toWireMessage(m)),
            max_tokens: req.maxTokens ?? 2048,
            ...(req.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
            ...(req.tools && req.tools.length > 0 ? { tools: req.tools } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Provider HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string; tool_calls?: ToolCall[] } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const message = data.choices?.[0]?.message;
        const text = message?.content ?? '';
        const toolCalls = message?.tool_calls && message.tool_calls.length > 0 ? message.tool_calls : undefined;
        if (!text && !toolCalls) throw new Error('Provider returned an empty completion');
        const realIn = data.usage?.prompt_tokens ?? tokensIn;
        const realOut = data.usage?.completion_tokens ?? estimateTokens(text);
        return {
          text,
          ...(toolCalls ? { toolCalls } : {}),
          provider: config.providerId,
          model: config.modelId,
          tokensIn: realIn,
          tokensOut: realOut,
          costCredits: costOf(realIn, realOut),
          latencyMs: Date.now() - started,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
    async stream(req: CompletionRequest, onDelta: StreamCallback): Promise<CompletionResult> {
      const started = Date.now();
      const tokensIn = req.messages.reduce((acc, m) => acc + estimateTokens(m.content), 0);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120_000);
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
            stream: true,
            ...(req.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
          }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`Provider HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let text = '';
        let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n');
          buffer = parts.pop() ?? '';
          for (const line of parts) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (payload === '[DONE]') continue;
            try {
              const evt = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: string } }>;
                usage?: { prompt_tokens?: number; completion_tokens?: number };
              };
              const delta = evt.choices?.[0]?.delta?.content;
              if (delta) {
                text += delta;
                onDelta(delta);
              }
              if (evt.usage) usage = evt.usage;
            } catch {
              // ignore malformed keep-alive lines
            }
          }
        }
        if (!text) throw new Error('Provider returned an empty stream');
        const realIn = usage?.prompt_tokens ?? tokensIn;
        const realOut = usage?.completion_tokens ?? estimateTokens(text);
        return {
          text,
          provider: config.providerId,
          model: config.modelId,
          tokensIn: realIn,
          tokensOut: realOut,
          costCredits: costOf(realIn, realOut),
          latencyMs: Date.now() - started,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
  return model;
}
