import { CompletionRequest, CompletionResult, ModelInfo } from './types.js';

export type StreamCallback = (delta: string) => void;

/**
 * Optional streaming capability on a model. Models that implement `stream`
 * must also implement `complete()`; the gateway uses `stream` when available
 * and falls back to a single-delta delivery of `complete()` otherwise.
 */
export interface StreamingModel extends ModelInfo {
  stream(req: CompletionRequest, onDelta: StreamCallback): Promise<CompletionResult>;
}

export function isStreamingCapable(m: ModelInfo): m is StreamingModel {
  return typeof (m as { stream?: unknown }).stream === 'function';
}
