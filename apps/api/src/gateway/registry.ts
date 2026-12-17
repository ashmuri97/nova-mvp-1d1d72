import { CompletionRequest, CompletionResult, HealthStatus, MmeCandidate, MmeEvaluation, ModelDescriptor, ModelInfo, RoutingProfile, TaskKind } from './types.js';
import { createLocalModel } from './local-engine.js';
import { createOpenAiCompatibleModel } from './openai-adapter.js';
import { makeDescriptor, PROFILE_WEIGHTS, scoreCompletion } from './util.js';
import { Language } from '../language.js';
import { StreamCallback, isStreamingCapable } from './streaming.js';

/** Options that shape the ranked candidate chain for a completion. */
export interface RouteOptions {
  /** Legacy switch: prefer cheaper models (maps to the economy profile). */
  preferCost?: boolean;
  /** Phase-3 routing profile. Overrides preferCost when both are given. */
  profile?: RoutingProfile;
}

/** Retry policy applied per model before the gateway falls back down the chain. */
export interface RetryOptions {
  /** Extra attempts per model after the first failure (default 1). */
  maxRetries?: number;
  /** Base delay of the exponential backoff in ms (default 400). */
  backoffMs?: number;
  /** Add up to ±25% randomness to each backoff delay (default true). */
  jitter?: boolean;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

function resolveProfile(opts: RouteOptions): RoutingProfile {
  if (opts.profile) return opts.profile;
  return opts.preferCost ? 'economy' : 'balanced';
}

/**
 * Unified Model Gateway.
 *
 * Registers providers/models, routes each task to the best available model by
 * quality, speed, cost, language and availability, retries transient failures
 * with exponential backoff, and falls back down the ranked list when a
 * provider keeps failing. The local economy engine is always registered last
 * as a guaranteed fallback so the platform stays usable without any external
 * provider.
 */
export class ModelGateway {
  private models: ModelInfo[] = [];
  private retry: Required<Pick<RetryOptions, 'maxRetries' | 'backoffMs' | 'jitter'>> & { sleep: (ms: number) => Promise<void> };

  constructor(options: RetryOptions = {}) {
    this.retry = {
      maxRetries: options.maxRetries ?? 1,
      backoffMs: options.backoffMs ?? 400,
      jitter: options.jitter ?? true,
      sleep: options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
  }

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
  route(taskKind: TaskKind, language: Language, opts: RouteOptions = {}): ModelInfo[] {
    const weights = PROFILE_WEIGHTS[resolveProfile(opts)];
    const scored = this.models
      .filter((m) => m.isEnabled() && m.id !== 'nova-local-economy-1')
      .filter((m) => m.capabilities.includes(taskKind))
      .filter((m) => m.languages.includes(language) || m.languages.includes('other'))
      .map((m) => {
        const costPenalty = (m.costPer1kIn + m.costPer1kOut) * weights.cost;
        const score = m.quality * weights.quality + m.speed * weights.speed - costPenalty;
        return { m, score };
      });
    scored.sort((a, b) => b.score - a.score);
    const chain = scored.map((s) => s.m);
    const local = this.models.find((m) => m.id === 'nova-local-economy-1');
    if (local) chain.push(local);
    return chain;
  }

  /** Wait before the next attempt on the same model (exponential backoff). */
  private async backoff(attempt: number): Promise<void> {
    const base = this.retry.backoffMs * 2 ** (attempt - 1);
    const delay = this.retry.jitter ? base * (0.75 + Math.random() * 0.5) : base;
    await this.retry.sleep(delay);
  }

  /** Try candidates in order, retrying each with backoff; returns the first successful completion. */
  async complete(req: CompletionRequest, opts: RouteOptions = {}): Promise<CompletionResult> {
    const chain = this.route(req.taskKind, req.language, opts);
    if (chain.length === 0) {
      throw new Error(`No enabled model supports task kind: ${req.taskKind}`);
    }
    const maxAttempts = Math.max(1, this.retry.maxRetries + 1);
    let lastError: unknown = null;
    for (const model of chain) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await model.complete(req);
        } catch (err) {
          lastError = err;
          if (attempt < maxAttempts) {
            await this.backoff(attempt);
          }
        }
      }
    }
    throw new Error(
      `All models failed for task ${req.taskKind}: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }

  /**
   * Streaming completion: uses the model's native `stream` when available,
   * otherwise delivers `complete()` as a single delta. Retries and falls back
   * down the ranked chain on failure, exactly like complete().
   */
  async completeStream(
    req: CompletionRequest,
    onDelta: StreamCallback,
    opts: RouteOptions = {}
  ): Promise<CompletionResult> {
    const chain = this.route(req.taskKind, req.language, opts);
    if (chain.length === 0) {
      throw new Error(`No enabled model supports task kind: ${req.taskKind}`);
    }
    const maxAttempts = Math.max(1, this.retry.maxRetries + 1);
    let lastError: unknown = null;
    for (const model of chain) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          if (isStreamingCapable(model)) {
            return await model.stream(req, onDelta);
          }
          const result = await model.complete(req);
          onDelta(result.text);
          return result;
        } catch (err) {
          lastError = err;
          if (attempt < maxAttempts) {
            await this.backoff(attempt);
          }
        }
      }
    }
    throw new Error(
      `All models failed for task ${req.taskKind}: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }

  /**
   * Probe every registered model in parallel (Phase 3). Models that do not
   * implement healthCheck are reported from their enabled state.
   */
  async checkHealth(): Promise<Array<{ id: string; displayName: string; provider: string; enabled: boolean; health: HealthStatus }>> {
    return Promise.all(
      this.models.map(async (m) => ({
        id: m.id,
        displayName: m.displayName,
        provider: m.id.split('@')[0],
        enabled: m.isEnabled(),
        health: m.healthCheck
          ? await m.healthCheck()
          : {
              ok: m.isEnabled(),
              latencyMs: 0,
              detail: 'No health probe implemented; reporting enabled state',
              checkedAt: new Date().toISOString(),
            },
      }))
    );
  }

  /**
   * Multi-Model Evaluation (Phase 3, tranche 2): run the top-N ranked
   * external models in parallel, score each successful response with the
   * deterministic heuristic scorer, and return the best one.
   *
   * The local engine is never an MME candidate (it is the fallback, not a
   * competitor). Candidates are tried once, without per-candidate retries:
   * a candidate that fails is recorded in `evaluation.failed`. When every
   * candidate fails — or no external model is registered at all — the call
   * degrades to complete(), which applies the usual retries, the ranked
   * fallback chain and the guaranteed local engine at the end.
   */
  async completeEvaluated(
    req: CompletionRequest,
    opts: RouteOptions = {},
    options: { topN?: number } = {}
  ): Promise<{ result: CompletionResult; evaluation: MmeEvaluation }> {
    const topN = Math.max(2, options.topN ?? 3);
    const candidates = this.route(req.taskKind, req.language, opts)
      .filter((m) => m.id !== 'nova-local-economy-1')
      .slice(0, topN);

    const evaluation: MmeEvaluation = { candidates: [], failed: [], chosen: '', reason: '' };

    if (candidates.length === 0) {
      const result = await this.complete(req, opts);
      evaluation.chosen = result.model;
      evaluation.reason = 'no external candidates; used the standard fallback chain';
      return { result, evaluation };
    }

    const settled = await Promise.allSettled(candidates.map((m) => m.complete(req)));
    const scored: Array<{ candidate: MmeCandidate; result: CompletionResult }> = [];
    settled.forEach((s, i) => {
      const model = candidates[i];
      if (s.status === 'fulfilled') {
        scored.push({
          candidate: {
            model: model.id,
            provider: model.id.split('@')[0],
            score: scoreCompletion(s.value, req),
            costCredits: s.value.costCredits,
            latencyMs: s.value.latencyMs,
          },
          result: s.value,
        });
      } else {
        evaluation.failed.push({
          model: model.id,
          reason: s.reason instanceof Error ? s.reason.message : String(s.reason),
        });
      }
    });

    if (scored.length === 0) {
      const result = await this.complete(req, opts);
      evaluation.chosen = result.model;
      evaluation.reason = 'all evaluated candidates failed; used the standard fallback chain';
      return { result, evaluation };
    }

    // Highest heuristic score wins; ties keep the higher-ranked candidate.
    let bestIdx = 0;
    scored.forEach((s, i) => {
      if (s.candidate.score > scored[bestIdx].candidate.score) bestIdx = i;
    });
    const best = scored[bestIdx];
    evaluation.candidates = scored.map((s) => s.candidate);
    evaluation.chosen = best.candidate.model;
    evaluation.reason = `highest heuristic score (${best.candidate.score}) among ${scored.length} evaluated candidate(s)`;
    return { result: best.result, evaluation };
  }
}

export function createDefaultGateway(): ModelGateway {
  const envRetries = Number(process.env.NOVA_MAX_RETRIES);
  const maxRetries =
    process.env.NOVA_MAX_RETRIES !== undefined && Number.isFinite(envRetries) && envRetries >= 0
      ? Math.floor(envRetries)
      : 1;
  const gateway = new ModelGateway({ maxRetries });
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
