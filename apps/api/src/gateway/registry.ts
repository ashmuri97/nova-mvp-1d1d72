import { CompletionRequest, CompletionResult, ModelDescriptor, ModelInfo, TaskKind } from './types.js';
import { createLocalModel } from './local-engine.js';
import { createOpenAiCompatibleModel } from './openai-adapter.js';
import { makeDescriptor } from './util.js';
import { Language } from '../language.js';
import { StreamCallback, isStreamingCapable } from './streaming.js';

/**
 * Unified Model Gateway.
 *
 * Registers providers/models, routes each task to the best available model by
 * quality, speed, cost, language and availability, and falls back down the
 * ranked list when a provider fails. The local economy engine is always
 * registered last as a guaranteed fallback so the platform stays usable
 * without any external provider.
 */
export class ModelGateway {
  private models: ModelInfo[] = [];

  register(model: ModelInfo): void {
    if (this.models.some((m) => m.id === model.id)) {
      throw new Error(`Model already registered: ${model.id}`);
    }
    this.models.push(model);
  }

  listDescriptors(): ModelDescriptor[] {
    return this.models.map((m) => makeDescriptor(m.id.split('@')[0], m));
  }

  /** Ranked candidate chain for a task: best score first, always ends with the local engine. */
  route(taskKind: TaskKind, language: Language, opts: { preferCost?: boolean } = {}): ModelInfo[] {
    const scored = this.models
      .filter((m) => m.isEnabled() && m.id !== 'nova-local-economy-1')
      .filter((m) => m.capabilities.includes(taskKind))
      .filter((m) => m.languages.includes(language) || m.languages.includes('other'))
      .map((m) => {
        const costPenalty = opts.preferCost
          ? (m.costPer1kIn + m.costPer1kOut) * 8
          : (m.costPer1kIn + m.costPer1kOut) * 2;
        const score = m.quality * 0.55 + m.speed * 0.25 - costPenalty;
        return { m, score };
      });
    scored.sort((a, b) => b.score - a.score);
    const chain = scored.map((s) => s.m);
    const local = this.models.find((m) => m.id === 'nova-local-economy-1');
    if (local) chain.push(local);
    return chain;
  }

  /** Try candidates in order; returns the first successful completion. */
  async complete(req: CompletionRequest, opts: { preferCost?: boolean } = {}): Promise<CompletionResult> {
    const chain = this.route(req.taskKind, req.language, opts);
    if (chain.length === 0) {
      throw new Error(`No enabled model supports task kind: ${req.taskKind}`);
    }
    let lastError: unknown = null;
    for (const model of chain) {
      try {
        return await model.complete(req);
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `All models failed for task ${req.taskKind}: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }

  /**
   * Streaming completion: uses the model's native `stream` when available,
   * otherwise delivers `complete()` as a single delta. Falls back down the
   * ranked chain on failure, exactly like complete().
   */
  async completeStream(
    req: CompletionRequest,
    onDelta: StreamCallback,
    opts: { preferCost?: boolean } = {}
  ): Promise<CompletionResult> {
    const chain = this.route(req.taskKind, req.language, opts);
    if (chain.length === 0) {
      throw new Error(`No enabled model supports task kind: ${req.taskKind}`);
    }
    let lastError: unknown = null;
    for (const model of chain) {
      try {
        if (isStreamingCapable(model)) {
          return await model.stream(req, onDelta);
        }
        const result = await model.complete(req);
        onDelta(result.text);
        return result;
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `All models failed for task ${req.taskKind}: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }
}

export function createDefaultGateway(): ModelGateway {
  const gateway = new ModelGateway();
  const external = createOpenAiCompatibleModel({
    providerId: 'openai-compatible',
    modelId: process.env.NOVA_OPENAI_MODEL || 'gpt-4o-mini',
    displayName: 'External LLM (OpenAI-compatible)',
    quality: 8.5,
    speed: 7,
    costPer1kIn: 0.15,
    costPer1kOut: 0.6,
  });
  gateway.register(external);
  gateway.register(createLocalModel());
  return gateway;
}
