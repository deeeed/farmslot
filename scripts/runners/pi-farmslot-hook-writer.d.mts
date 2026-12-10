export function piFailureKind(failure: unknown): 'transport' | undefined;
export function writePiReasoningReceipt(
  sessionPath: string | null | undefined,
  configuration: {
    provider: string;
    model: string;
    effectiveReasoning?: import('@farmslot/protocol').EffectiveReasoning;
  },
): void;

export interface PiMessageUsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number | null;
  localFree: boolean;
  model: string | null;
}

export function piMessageTokenUsage(message: unknown): number;
export function piMessageUsageDelta(message: unknown): PiMessageUsageDelta | null;
export function piTurnFailure(messages: unknown): string | null;

export interface PiHookParams {
  obsDir: string;
  event: string;
  sessionId?: string | null;
  transcriptPath?: string | null;
  promptText?: string | null;
  toolName?: string | null;
  cwd?: string | null;
  usageTokens?: number;
  liveUsageDelta?: PiMessageUsageDelta | null;
  startupGraceMs?: number | null;
  failure?: string | null;
  env?: Record<string, string | undefined>;
}

export interface PiHookRecord {
  schemaVersion: number;
  observedAt: number;
  timestamp: number;
  hook_event_name: string;
  event: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  tool_name?: string;
  tmuxPane?: string;
  slotId?: string;
  runner: string;
  failure?: string;
  failureKind?: 'transport';
  turnStartedAt?: number;
  turnActive?: boolean;
  startupGraceMs?: number | null;
  lastToolProgressAt: number | null;
  lastTokenProgressAt?: number;
  rootSessionId?: string;
  runnerPromptDigest?: string;
  sentAt?: number;
}

export function writePiHook(params: PiHookParams): PiHookRecord;
