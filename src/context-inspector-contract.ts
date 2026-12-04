/** Observation-only records. Never append these records to Pi sessions or model context. */
export interface PromptSection {
  id: string; label: string; text: string; characters: number; estimatedTokens: number;
}
export interface InspectedSkill {
  name: string; description: string; filePath?: string; snapshotHash?: string;
  loaded?: boolean; loadedFiles?: string[];
}
export interface InspectedTool { name: string; description: string; parameters: unknown; }
export interface InspectedMessage {
  index: number; role: string; timestamp?: number; estimatedTokens: number; content: unknown;
  source?: 'history' | 'new_input' | 'temporary_memory' | 'compaction';
  replyTargetMessageIds?: string[]; truncated?: boolean; originalLength?: number;
  isNewInput?: boolean; toolCallId?: string; toolName?: string; isError?: boolean;
}
export interface ContextSnapshot {
  schemaVersion: 1; operation: 'run' | 'scheduled' | 'memory' | 'compact';
  runId: string; requestIndex: number; configRevision: number;
  model: string; api: string; thinkingLevel: string; supportsImages: boolean;
  startedAt: number; firstEventMs?: number; durationMs: number;
  status: 'completed' | 'failed' | 'cancelled';
  inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalTokens?: number; cacheHitRate?: number;
  contextWindow: number; estimatedTokens: number; contextOccupancy: number;
  systemPrompt: string; sections: PromptSection[]; skills: InspectedSkill[]; tools: InspectedTool[];
  messages: InspectedMessage[]; memory?: Record<string, unknown>; providerPayload?: unknown; truncated?: boolean;
}
export interface PromptPreview {
  schemaVersion: 1; configRevision: number; generatedAt: number;
  model: string; api: string; thinkingLevel: string; supportsImages: boolean;
  contextWindow: number; estimatedTokens: number; systemPrompt: string; sections: PromptSection[];
  skills: InspectedSkill[]; tools: InspectedTool[]; currentSnapshotHash?: string; stickerSnapshotHash?: string;
  permissions: Record<string, boolean>;
}
export interface ReplyDecisionSnapshot {
  schemaVersion: 1; decisionId: string; configRevision: number | string;
  startedAt: number; durationMs: number; model: string; threshold: number;
  lightReactionThreshold?: number; lightReactionMessageId?: string;
  status: 'completed' | 'timeout' | 'http_error' | 'invalid_response' | 'cancelled' | 'queue_full';
  errorCode?: string;
  candidates: Array<{messageId: string; text: string; score?: number; triggered: boolean}>;
  input?: unknown;
}
export interface PromptPreviewResponse {
  preview: PromptPreview | null; source: 'worker' | 'console';
  status: 'current' | 'pending' | 'stopped' | 'unavailable'; desiredRevision: number; appliedRevision: number;
}
