// methods/tmux.ts — node-scoped tmux worker inventory

export type TmuxWorkerStatusSource =
  | 'hook'
  | 'statusline'
  | 'task-file'
  | 'tmux'
  | 'gateway'
  | 'inferred'
  | 'unknown';

export type TmuxWorkerStatusConfidence = 'high' | 'medium' | 'low';

export type TmuxWorkerActivityState = 'active' | 'waiting' | 'idle' | 'stale' | 'unknown';
export type TmuxWorkerAttentionReason =
  | 'waiting'
  | 'idle'
  | 'stale-signal'
  // ADR-032 Phase 3A: hook/statusline liveness lapsed for an event-driven runner while the
  // pane-retirement flag is on — the operator must know before a nudge is attempted.
  | 'observability-degraded';

export interface TmuxWorkerRef {
  nodeId: string;
  session: string;
  window?: string;
  windowName?: string;
  pane?: string;
  paneId?: string;
  target: string;
}

export interface TmuxWorkerStatusReading {
  label: string;
  source: TmuxWorkerStatusSource;
  confidence: TmuxWorkerStatusConfidence;
  observedAt?: number;
  stale?: boolean;
  state?: TmuxWorkerActivityState;
  requiresAttention?: boolean;
  attentionReason?: TmuxWorkerAttentionReason;
  conflicts?: string[];
}

export interface TmuxWorkerSummary {
  ref: TmuxWorkerRef;
  title?: string;
  cwd?: string;
  command?: string;
  /**
   * Runner ids whose registry process matchers hit `command`, limited to runners
   * safe to identify without a recorded runner identity. Absent when none match.
   */
  processRunnerIds?: string[];
  pid?: number;
  /** Gateway supports ending this unmanaged session with a fresh identity check. */
  canEndSession?: boolean;
  /** tmux kept the pane after its process exited (`pane_dead`). Absent on older nodes. */
  dead?: boolean;
  width?: number;
  height?: number;
  active?: boolean;
  linkedSlotId?: string;
  linkedRunId?: string;
  /**
   * Runner of the linked run (`metrics.runner`, or the agent context's runner for a review
   * session), set only on the pane that runs that worker. Other panes in the session omit it.
   */
  linkedRunner?: string;
  linkedFamilyId?: string;
  branch?: string;
  lastChangedAt?: number;
  status: TmuxWorkerStatusReading;
}

export interface TmuxWorkerNodeSummary {
  panes: number;
  active: number;
  waiting: number;
  idle: number;
  stale: number;
  unknown: number;
}

export interface TmuxWorkerNodeResult {
  nodeId: string;
  connected: boolean;
  ok: boolean;
  observedAt: number;
  workers: TmuxWorkerSummary[];
  summary?: TmuxWorkerNodeSummary;
  hiddenWorkers?: number;
  error?: string;
}

export interface TmuxWorkerListParams {
  /** Keep disconnected selected sources. Farm-wide discovery only admits connected machines with enabled slots. Default true. */
  includeDisconnected?: boolean;
  /** Limit inventory collection to one machine. */
  machine?: string;
  /** Limit inventory collection to a set of machines. */
  machines?: string[];
}

/** Creates an independent user shell, separate from run and slot sessions. */
export interface TmuxWorkerCreateSessionParams {
  nodeId: string;
  /** Folder on that machine to start in: absolute, or under `~`. Defaults to the home folder. */
  cwd?: string;
}

const TMUX_SESSION_CWD_MAX = 4096;

/** Why `cwd` can never name a starting folder; the machine itself checks that the folder exists. */
export function tmuxSessionCwdError(cwd: unknown): string | undefined {
  if (typeof cwd !== 'string' || !cwd.trim()) return 'Working directory must be a folder path';
  if (cwd.length > TMUX_SESSION_CWD_MAX)
    return `Working directory must be at most ${TMUX_SESSION_CWD_MAX} characters`;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(cwd))
    return 'Working directory must not contain control characters';
  if (!/^(?:\/|~(?:\/|$))/.test(cwd))
    return 'Working directory must be an absolute path, or start with ~/';
  return undefined;
}

export interface TmuxWorkerCreateSessionResult {
  worker: TmuxWorkerRef;
  pid: number;
}

export interface TmuxWorkerEndSessionParams {
  worker: TmuxWorkerRef;
  /** Pane process shown when the operator confirmed the action. */
  expectedPid: number;
}

export interface TmuxWorkerListResult {
  observedAt: number;
  nodes: TmuxWorkerNodeResult[];
  workers: TmuxWorkerSummary[];
  hiddenWorkers?: number;
}

export type TmuxWorkerRestoreMode = 'reconcile' | 'restore-window' | 'reload-session';

export interface TmuxWorkerRestoreParams {
  slotId: string;
  runId?: string;
  contextId?: string;
  mode?: TmuxWorkerRestoreMode;
}

export interface TmuxWorkerRestoreContextResult {
  contextId: string;
  role: string;
  status: 'live' | 'restored-window' | 'reloaded-session' | 'missing' | 'dead' | 'skipped';
  target?: TmuxWorkerRef;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  detail?: string;
}

export interface TmuxWorkerRestoreResult {
  slotId: string;
  runId?: string;
  restored: boolean;
  contexts: TmuxWorkerRestoreContextResult[];
}

// Gateway↔node private tmux pane inventory payload. Public because the gateway
// and node packages share protocol types, but not exposed as a JSON-RPC method.
export interface NodeTmuxPaneSignals {
  hook?: {
    label?: string;
    observedAt?: number;
    event?: string;
  };
  statusline?: {
    label?: string;
    observedAt?: number;
    busy?: boolean;
    model?: string;
    ctxPct?: number;
  };
  taskFile?: {
    label?: string;
    observedAt?: number;
    status?: string;
    phase?: string;
  };
  process?: {
    label?: string;
    observedAt?: number;
    active?: boolean;
    cpuPct?: number;
    runningProcesses?: number;
  };
}

export interface NodeTmuxPane {
  session: string;
  window: string;
  windowName?: string;
  pane: string;
  paneId?: string;
  target: string;
  active?: boolean;
  width?: number;
  height?: number;
  title?: string;
  cwd?: string;
  command?: string;
  pid?: number;
  /** tmux kept the pane after its process exited (`pane_dead`). Absent on older nodes. */
  dead?: boolean;
  branch?: string;
  observedAt?: number;
  lastChangedAt?: number;
  signals?: NodeTmuxPaneSignals;
}

export interface NodeTmuxPanesResult {
  panes: NodeTmuxPane[];
}
