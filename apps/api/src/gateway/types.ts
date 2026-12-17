export type TaskKind =
  | 'simple_qa'
  | 'writing'
  | 'analysis'
  | 'planning'
  | 'coding'
  | 'data'
  | 'file_analysis'
  | 'translation'
  | 'education';

export type Language = 'ar' | 'en' | 'other';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  /** Tool name (role: 'tool'). */
  name?: string;
  /** Provider tool_call id this message answers (role: 'tool'). */
  toolCallId?: string;
  /** Tool calls the model requested (role: 'assistant' echo of a tool round). */
  toolCalls?: ToolCall[];
}

/** A server-side tool offered to the model (OpenAI-compatible function shape). */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** A tool invocation requested by a model (arguments is a JSON string). */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** How a completion should be formatted. */
export type ResponseFormat = 'text' | 'json';

/**
 * Routing profile used to weight model selection:
 * quality — best output quality, cost is secondary.
 * balanced — the previous default weighting.
 * economy — cheapest capable model first (legacy preferCost behavior).
 */
export type RoutingProfile = 'quality' | 'balanced' | 'economy';

export interface CompletionRequest {
  messages: ChatMessage[];
  taskKind: TaskKind;
  language: Language;
  maxTokens?: number;
  /** Ask capable providers for structured JSON output. */
  responseFormat?: ResponseFormat;
  /** Server-side tools the model may ask to run (Phase 3, tranche 3). */
  tools?: ToolDefinition[];
}

export interface CompletionResult {
  text: string;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  costCredits: number;
  latencyMs: number;
  /** Tool calls the model requested instead of (or with) a final text answer. */
  toolCalls?: ToolCall[];
}

/** Result of a provider health probe (GET /api/models/health). */
export interface HealthStatus {
  ok: boolean;
  latencyMs: number;
  detail?: string;
  checkedAt: string;
}

export interface ModelInfo {
  id: string;
  displayName: string;
  capabilities: TaskKind[];
  /** 0..10 */
  quality: number;
  /** 0..10 */
  speed: number;
  /** credits per 1k input tokens */
  costPer1kIn: number;
  /** credits per 1k output tokens */
  costPer1kOut: number;
  languages: Language[];
  /** whether the provider is configured and reachable in this deployment */
  isEnabled: () => boolean;
  complete: (req: CompletionRequest) => Promise<CompletionResult>;
  /**
   * Optional native streaming (SSE deltas). When absent, the gateway's
   * completeStream() delivers the complete() result as a single delta.
   */
  stream?: (req: CompletionRequest, onDelta: (delta: string) => void) => Promise<CompletionResult>;
  /**
   * Optional provider health probe for /api/models/health. Models without a
   * probe are reported from their enabled state.
   */
  healthCheck?: () => Promise<HealthStatus>;
}

export interface ModelDescriptor {
  id: string;
  displayName: string;
  provider: string;
  capabilities: TaskKind[];
  quality: number;
  speed: number;
  costPer1kIn: number;
  costPer1kOut: number;
  languages: Language[];
  enabled: boolean;
}

/** One scored candidate of a multi-model evaluation (Phase 3, tranche 2). */
export interface MmeCandidate {
  model: string;
  provider: string;
  /** Deterministic heuristic score, higher is better. */
  score: number;
  costCredits: number;
  latencyMs: number;
}

/** Outcome of a multi-model evaluation run. */
export interface MmeEvaluation {
  candidates: MmeCandidate[];
  failed: Array<{ model: string; reason: string }>;
  chosen: string;
  reason: string;
}
