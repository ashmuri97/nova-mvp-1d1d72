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
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  taskKind: TaskKind;
  language: Language;
  maxTokens?: number;
}

export interface CompletionResult {
  text: string;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  costCredits: number;
  latencyMs: number;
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
