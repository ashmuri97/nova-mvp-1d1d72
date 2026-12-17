import { createOpenAiImageModel } from './image-adapter.js';
import type { HealthStatus } from './types.js';

/**
 * Image generation gateway (Phase 4, Creative Studio — tranche 1).
 *
 * A registry of media providers, ranked per request, with per-model retries
 * (exponential backoff, injectable for tests) and fallback down the ranked
 * chain — the same policies as the chat ModelGateway.
 *
 * Honest difference from chat: there is NO local fallback. The NOVA local
 * economy engine cannot generate images, so it is deliberately not
 * registered here. When no image provider is configured — or none supports
 * the requested size — the gateway reports an empty chain and the caller
 * surfaces a clear 503 instead of silently faking an image.
 */

export type ImageSize = '1024x1024' | '1024x1792' | '1792x1024';

/** Sizes offered by the default OpenAI-compatible image adapter. */
export const DEFAULT_IMAGE_SIZES: ImageSize[] = ['1024x1024', '1024x1792', '1792x1024'];

export interface ImageRequest {
  prompt: string;
  size: ImageSize;
}

export interface ImageResult {
  /** PNG image bytes, base64-encoded (providers are asked for b64_json). */
  base64Png: string;
  provider: string;
  model: string;
  size: string;
  costCredits: number;
  latencyMs: number;
}

export interface ImageModelInfo {
  id: string;
  displayName: string;
  provider: string;
  /** Sizes this model can generate; requests outside the list skip it. */
  sizes: ImageSize[];
  /** Flat cost in credits per generated image. */
  costPerImage: number;
  /** 0..10, used for ranking. */
  quality: number;
  /** Whether the provider is configured and reachable in this deployment. */
  isEnabled: () => boolean;
  generate: (req: ImageRequest) => Promise<ImageResult>;
  /** Optional provider health probe (same shape as the chat models). */
  healthCheck?: () => Promise<HealthStatus>;
}

export interface ImageModelDescriptor {
  id: string;
  displayName: string;
  provider: string;
  sizes: ImageSize[];
  costPerImage: number;
  quality: number;
  enabled: boolean;
}

export interface ImageRetryOptions {
  /** Extra attempts per model after the first failure (default 1). */
  maxRetries?: number;
  /** Base delay of the exponential backoff in ms (default 400). */
  backoffMs?: number;
  /** Add up to ±25% randomness to each backoff delay (default true). */
  jitter?: boolean;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export function isImageSize(value: unknown): value is ImageSize {
  return value === '1024x1024' || value === '1024x1792' || value === '1792x1024';
}

/**
 * Ranked chain of image models for a request: enabled models that support
 * the requested size, best quality first, ties broken by lower cost.
 */
export class ImageGateway {
  private models: ImageModelInfo[] = [];
  private retry: Required<Pick<ImageRetryOptions, 'maxRetries' | 'backoffMs' | 'jitter'>> & { sleep: (ms: number) => Promise<void> };

  constructor(options: ImageRetryOptions = {}) {
    this.retry = {
      maxRetries: options.maxRetries ?? 1,
      backoffMs: options.backoffMs ?? 400,
      jitter: options.jitter ?? true,
      sleep: options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
  }

  register(model: ImageModelInfo): void {
    if (this.models.some((m) => m.id === model.id)) {
      throw new Error(`Image model already registered: ${model.id}`);
    }
    this.models.push(model);
  }

  listDescriptors(): ImageModelDescriptor[] {
    return this.models.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      provider: m.provider,
      sizes: m.sizes,
      costPerImage: m.costPerImage,
      quality: m.quality,
      enabled: m.isEnabled(),
    }));
  }

  /** Enabled models supporting the size, ranked: quality desc, then cost asc. */
  chain(size: ImageSize): ImageModelInfo[] {
    return this.models
      .filter((m) => m.isEnabled() && m.sizes.includes(size))
      .sort((a, b) => (b.quality - a.quality) || (a.costPerImage - b.costPerImage));
  }

  /** Cheapest configured cost for a size — used for pre-execution estimates. */
  estimateCost(size: ImageSize): number | null {
    const chain = this.chain(size);
    return chain.length === 0 ? null : Math.min(...chain.map((m) => m.costPerImage));
  }

  private async backoff(attempt: number): Promise<void> {
    const base = this.retry.backoffMs * 2 ** (attempt - 1);
    const delay = this.retry.jitter ? base * (0.75 + Math.random() * 0.5) : base;
    await this.retry.sleep(delay);
  }

  /**
   * Generate an image, trying each model in the ranked chain with per-model
   * retries and exponential backoff before falling back to the next model.
   * Throws when the chain is empty or every model kept failing; it never
   * fabricates a placeholder image.
   */
  async generate(req: ImageRequest): Promise<ImageResult> {
    const chain = this.chain(req.size);
    if (chain.length === 0) {
      throw new Error(`No enabled image model supports size ${req.size}`);
    }
    const maxAttempts = Math.max(1, this.retry.maxRetries + 1);
    let lastError: unknown = null;
    for (const model of chain) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await model.generate(req);
        } catch (err) {
          lastError = err;
          if (attempt < maxAttempts) {
            await this.backoff(attempt);
          }
        }
      }
    }
    throw new Error(
      `All image models failed for size ${req.size}: ${lastError instanceof Error ? lastError.message : String(lastError)}`
    );
  }
}

/**
 * Default deployment registry: one OpenAI-compatible image model, enabled
 * only when an image key is configured. No local fallback exists (see the
 * module comment) — an unconfigured deployment honestly returns 503 from
 * the image endpoints.
 */
export function createDefaultImageGateway(): ImageGateway {
  const envRetries = Number(process.env.NOVA_MAX_RETRIES);
  const maxRetries =
    process.env.NOVA_MAX_RETRIES !== undefined && Number.isFinite(envRetries) && envRetries >= 0
      ? Math.floor(envRetries)
      : 1;
  const gateway = new ImageGateway({ maxRetries });
  gateway.register(
    createOpenAiImageModel({
      providerId: 'openai-compatible',
      modelId: process.env.NOVA_IMAGE_MODEL || 'gpt-image-1',
      displayName: 'External image model (OpenAI-compatible)',
      quality: 8.5,
      // Default flat cost per image in credits; deployment-configurable.
      costPerImage: Number(process.env.NOVA_IMAGE_COST_PER_IMAGE) > 0
        ? Number(process.env.NOVA_IMAGE_COST_PER_IMAGE)
        : 4,
    })
  );
  return gateway;
}
