import { HealthStatus } from './types.js';
import { ImageModelInfo, ImageRequest, ImageResult, ImageSize, DEFAULT_IMAGE_SIZES } from './image-registry.js';

/**
 * OpenAI-compatible image-generation adapter (Phase 4, Creative Studio).
 *
 * Calls `POST {base}/images/generations` with `response_format: "b64_json"`
 * so the image bytes arrive inline — no second fetch of a provider URL is
 * needed (and none is attempted: a provider that answers with only a URL
 * fails with a clear error instead of being silently ignored).
 *
 * Enabled only when an image key is configured (NOVA_IMAGE_API_KEY, or the
 * shared NOVA_OPENAI_API_KEY / OPENAI_API_KEY as a fallback). The base URL
 * and model id are configurable so any OpenAI-compatible media gateway can
 * be registered, mirroring the chat adapter.
 *
 * Honest scope: generation only. Image editing (`/images/edits`, multipart)
 * and variations are planned for a later Creative Studio tranche; nothing
 * here claims to edit an existing image.
 */
export function createOpenAiImageModel(config: {
  providerId: string;
  modelId: string;
  displayName: string;
  /** 0..10, used by the image gateway ranking. */
  quality: number;
  /** Flat cost in credits per generated image. */
  costPerImage: number;
  sizes?: ImageSize[];
  baseUrl?: string;
  apiKey?: string;
}): ImageModelInfo {
  const baseUrl = (config.baseUrl || process.env.NOVA_IMAGE_BASE_URL || process.env.NOVA_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const apiKey = config.apiKey || process.env.NOVA_IMAGE_API_KEY || process.env.NOVA_OPENAI_API_KEY || process.env.OPENAI_API_KEY || '';
  const sizes = config.sizes ?? DEFAULT_IMAGE_SIZES;

  const model: ImageModelInfo = {
    id: config.modelId,
    displayName: config.displayName,
    provider: config.providerId,
    sizes,
    costPerImage: config.costPerImage,
    quality: config.quality,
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
    async generate(req: ImageRequest): Promise<ImageResult> {
      if (!sizes.includes(req.size)) {
        throw new Error(`Model ${config.modelId} does not support size ${req.size}`);
      }
      const started = Date.now();
      const controller = new AbortController();
      // Image generation is slow: allow up to 120s before aborting.
      const timeout = setTimeout(() => controller.abort(), 120_000);
      try {
        const res = await fetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: config.modelId,
            prompt: req.prompt,
            size: req.size,
            // b64_json keeps the bytes inline; the URL form is not fetched.
            response_format: 'b64_json',
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Provider HTTP ${res.status}`);
        }
        const data = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
        const b64 = data.data?.[0]?.b64_json;
        if (!b64) {
          throw new Error(data.data?.[0]?.url
            ? 'Provider returned a URL instead of inline b64_json image data'
            : 'Provider returned no image data');
        }
        return {
          base64Png: b64,
          provider: config.providerId,
          model: config.modelId,
          size: req.size,
          // Flat per-image cost: image APIs do not report token usage.
          costCredits: config.costPerImage,
          latencyMs: Date.now() - started,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
  return model;
}
