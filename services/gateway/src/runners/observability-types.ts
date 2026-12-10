import type {
  AgentContext,
  LiveSessionUsage,
  Run,
  RunnerReasoningReceipt,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';

import type { MonitorProgressKind } from './observability-progress.js';

export type ObservabilitySource = 'hook' | 'statusline' | 'signal' | 'pane' | 'unknown';
export type ObservabilityConfidence = 'high' | 'medium' | 'low';

export interface ObservabilityReading<T> {
  value: T;
  source: ObservabilitySource;
  confidence: ObservabilityConfidence;
  /** ms since epoch of the underlying event/file mtime. */
  observedAt: number;
  /** Last structured tool event in this turn; null means none, absent means unsupported. */
  lastToolProgressAt?: number | null;
  /** Current turn baseline or latest native assistant token-usage progress. */
  lastTokenProgressAt?: number;
  /** True only when prompt-acceptance evidence matched the requested prompt itself. */
  exactPromptMatch?: boolean;
  /** Error from the exact runner-native terminal turn event, never rendered output. */
  failure?: string;
  /** 'transport' when the runner reports its model connection dropped: the turn ended, not the runner. */
  failureKind?: 'transport';
  /** Persisted runner session that emitted the reading, when the provider exposes it. */
  sessionId?: string;
  /** Stable identity of the runner turn that emitted the reading. */
  turnToken?: string;
  /** Active input's startup grace from its turn clock; null means wait for turn completion. */
  startupGraceMs?: number | null;
  /** Standardized provisional live usage carried on the runner's observability snapshot. */
  liveUsage?: LiveSessionUsage;
}

export type RunnerActivity = 'idle' | 'composing' | 'tool-running' | 'awaiting-input' | 'unknown';
export type RunnerSessionDeliveryState = 'idle' | 'active' | 'unknown';
export type RunnerBackgroundWorkState = 'idle' | 'active' | 'unknown';

export type ObservabilityScope = 'event-driven' | 'pane-only' | 'none';

export type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

export interface RunnerTaskProgressInput {
  run: Run;
  context: AgentContext | undefined;
  vars: SlotVars;
}

/** Null means this execution mode uses the runner's ordinary observations. */
export type RunnerTaskProgressReader = (
  input: RunnerTaskProgressInput,
) => Promise<MonitorProgressKind | null>;

export interface HookRecord {
  startupGraceMs?: number | null;
  /** Pi's current turn baseline or latest nonzero native assistant usage. */
  lastTokenProgressAt?: number;
  /** Error emitted by this exact native terminal turn. */
  failure?: string;
  /** The runner's classification of `failure`; only 'transport' is defined. */
  failureKind?: string;
  schemaVersion?: number;
  observedAt?: number;
  observed_at?: number;
  timestamp?: number;
  hook_event_name?: string;
  event?: string;
  tool_name?: string;
  notification_type?: string;
  source?: string;
  tool_use_id?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  runnerPromptDigest?: string;
  turnStartedAt?: number;
  turnActive?: boolean;
  lastToolProgressAt?: number | null;
  /** Root runner session currently owning the tmux pane. */
  rootSessionId?: string;
  sentAt?: number;
  tmuxPane?: string;
  slotId?: string;
  /** Standardized provisional live usage written by the runner hook/extension. */
  liveUsage?: LiveSessionUsage;
}

export interface StatuslineRecord {
  schemaVersion?: number;
  observedAt?: number;
  observed_at?: number;
  timestamp?: number;
  mtime?: number;
  busy?: boolean;
  model?: string;
  ctxPct?: number;
  contextPct?: number;
  tmuxPane?: string;
  /** Standardized provisional live usage written by the statusline hook. */
  liveUsage?: LiveSessionUsage;
}

export interface RunnerObservability {
  /** Adapter-owned serialized request receipt, fenced to this saved conversation. */
  getReasoningReceipt?(
    vars: SlotVars,
    session: { sessionId: string; sessionPath: string; model: string; since: number },
  ): Promise<RunnerReasoningReceipt | null>;
  /** Runner-owned questions only; a null value does not rule out other permission gates. Null reading means unknown. */
  getPendingQuestion?(
    vars: SlotVars,
    target: string,
  ): Promise<ObservabilityReading<string | null> | null>;
  /** Enter-submitted input may steer an active turn with exact queue/native proof. */
  supportsMidTurnPrompt?: boolean;
  /** How this provider proves that the exact prompt was accepted. */
  promptAcceptanceMode?: 'hook-digest' | 'native-text';
  getActivity(vars: SlotVars, target: string): Promise<ObservabilityReading<RunnerActivity> | null>;
  /** Work that can continue after the foreground turn ends. Null means unsupported. */
  getBackgroundWorkState?(
    vars: SlotVars,
    target: string,
  ): Promise<ObservabilityReading<RunnerBackgroundWorkState> | null>;
  /**
   * Durable state of the whole runner turn currently bound to a tmux target.
   * Unlike transient activity, an active turn remains active across a long tool
   * call until the runner emits its terminal turn event.
   */
  getTurnState?(
    vars: SlotVars,
    target: string,
    /** Exact leased turn to resolve when pane snapshots may be owned by a child session. */
    expectedTurnToken?: string,
  ): Promise<ObservabilityReading<RunnerSessionDeliveryState> | null>;
  getContextPct(vars: SlotVars, target: string): Promise<ObservabilityReading<number> | null>;
  activeTool(vars: SlotVars, target: string): Promise<ObservabilityReading<string> | null>;
  lastTurnCompletedAt(vars: SlotVars, target: string): Promise<ObservabilityReading<number> | null>;
  /**
   * Capture the provider's own clock immediately before prompt delivery. Native
   * session histories must compare against this baseline instead of the
   * gateway clock because fleet nodes can be skewed.
   */
  capturePromptAcceptanceBaseline?(vars: SlotVars, target: string): Promise<number>;
  /** Resolve the runner-native session id stored inside one persisted session. */
  resolveSessionId?(vars: SlotVars, sessionPath: string): Promise<string | null>;
  listSessionFiles?(vars: SlotVars): Promise<string[]>;
  /** Resolve the exact native session currently owned by one tmux target. */
  getSessionBinding?(
    vars: SlotVars,
    target: string,
    /** Current exact pane-process start; providers must not bind older session activity. */
    observedNotBeforeMs?: number,
  ): Promise<{
    sessionId: string;
    sessionPath: string;
    observedAt: number;
  } | null>;
  /**
   * Prove that a LIVE runner process is resuming one exact persisted session.
   *
   * Fresh-launch attribution keys on session activity newer than the pane
   * process, which a resumed session can never satisfy: its transcript predates
   * the process that reopened it. Providers answer this from the live process
   * itself (for example the runner's own resume argv), so a reopened
   * conversation is recognized without weakening fresh-launch attribution.
   */
  verifyResumedSessionBinding?(
    vars: SlotVars,
    /** PID of the live runner process, already proven to sit under the pane. */
    runnerPid: string,
    expectedSessionId: string,
    /** Canonical saved conversation path for the runner-owned identity check. */
    expectedSessionPath: string,
    /**
     * `indeterminate` means the provider could not decide — callers must degrade
     * to unknown liveness rather than treat it as a proven absence.
     */
    /**
     * Flattened `ps` argv is diagnostic only: a value containing spaces can
     * hide or imitate a session argument. OS argument vectors may certify an
     * explicit resume when the provider parses its supported options exactly.
     */
  ): Promise<{
    ok: boolean;
    indeterminate?: true;
    reason?: string;
    argvVerdict?: string;
  }>;
  /**
   * Upgrade one persisted binding to the runner's current native identity.
   * Providers must reject ids that are neither current nor a format they
   * previously persisted; callers fail closed when normalization rejects it.
   */
  normalizeRetainedSessionBinding?(
    vars: SlotVars,
    binding: { sessionId: string; sessionPath: string },
  ): Promise<{ sessionId: string; sessionPath: string } | null>;
  promptAccepted(
    vars: SlotVars,
    target: string,
    promptDigest: string,
    sinceMs: number,
    // ADR-032 Phase 3A: when true (pane-retired send path), absent hooks resolve to null
    // (non-authoritative → degrade/hold) instead of main's medium-`false`. Default false keeps
    // Phase-2 flag-off behavior byte-identical.
    paneRetired?: boolean,
    /** Exact prompt text for native providers whose session protocol exposes it. */
    promptText?: string,
  ): Promise<ObservabilityReading<boolean> | null>;
  /** Exact prompt acceptance from one persisted runner-native session history. */
  promptAcceptedInSession?(
    vars: SlotVars,
    target: string,
    sessionId: string,
    sessionPath: string,
    promptText: string,
    sinceMs: number,
  ): Promise<ObservabilityReading<boolean> | null>;
  /**
   * Durable delivery state for one persisted runner session. Unlike transient
   * activity, a terminal Stop remains idle until a later event in that same
   * session supersedes it.
   */
  getSessionDeliveryState(
    vars: SlotVars,
    target: string,
    sessionId: string,
    sessionPath: string,
  ): Promise<ObservabilityReading<RunnerSessionDeliveryState> | null>;
}
