// methods/tmux-workers.ts — registered-node tmux worker inventory

import {
  type ExecResult,
  type FleetStatus,
  isTerminalRunStatus,
  type NodeTmuxPane,
  type NodeTmuxPanesResult,
  type OkResult,
  type PoolConfig,
  primaryRoleForFlow,
  type Run,
  type RunStatus,
  type TmuxWorkerActivityState,
  type TmuxWorkerAttentionReason,
  type TmuxWorkerEndSessionParams,
  type TmuxWorkerFilterConfig,
  type TmuxWorkerFilterRule,
  type TmuxWorkerListParams,
  type TmuxWorkerListResult,
  type TmuxWorkerNodeResult,
  type TmuxWorkerNodeSummary,
  type TmuxWorkerRef,
  type TmuxWorkerSummary,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { resolveMachinePoolConfig } from '../fleet/machine-pool.js';
import { type ConnectedNode, getAllNodes, getNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { loadFleetStatus, loadPoolConfigs } from '../fleet/state.js';
import {
  publishWorkerResources,
  scheduleWorkerStatusExpiry,
  WORKER_PANE_RECENT_CHANGE_MS,
  WORKER_SIGNAL_FRESH_MS,
} from '../resources/worker-changes.js';
import {
  type AdmittedWorkerSource,
  assertWorkerObservationCurrent,
  requireWorkerObservation,
} from '../resources/worker-observations.js';
import {
  isRunnerPaneRetired,
  normalizeRunner,
  runnerIdsMatchingPaneCommand,
} from '../runners/registry.js';
import * as runStore from '../runs/store.js';
import { endTmuxSessionArgv } from '../runtime/tmux-session-control.js';
import { reviewWorkspaceShellSession } from '../runtime/workspace-terminal.js';

function correlationRuns() {
  if (typeof runStore.getCorrelationRuns === 'function') {
    return runStore.getCorrelationRuns();
  }
  return runStore
    .getAllRuns()
    .filter(
      (run) =>
        !isTerminalRunStatus(run.status) ||
        Boolean(run.reviewWorkspace && !run.reviewWorkspace.cleanedAt),
    );
}

const TMUX_PANES_TIMEOUT_MS = 5_000;
const SIGNAL_FRESH_MS = WORKER_SIGNAL_FRESH_MS;
const PANE_RECENT_CHANGE_MS = WORKER_PANE_RECENT_CHANGE_MS;
const NODE_TMUX_PUSH_SNAPSHOT_FRESH_MS = 30_000;
// Degraded fallback when live tmux.panes times out — cap age so inventory cannot lie forever.
const NODE_TMUX_STALE_FALLBACK_MAX_MS = 5 * 60_000;
const FILTERED_WORKER_ERROR = 'worker target is excluded by tmux worker filter config';
const nodeTmuxPaneSnapshots = new Map<
  string,
  { observedAt: number; panes: NodeTmuxPane[]; connection?: ConnectedNode }
>();

const WAITING_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'blocked',
  'paused',
  'human-gating',
  'ci-watching',
]);

function isFresh(signalObservedAt: number | undefined, now: number): boolean {
  return signalObservedAt != null && now - signalObservedAt <= SIGNAL_FRESH_MS;
}

function tmuxPaneActivityState(
  pane: NodeTmuxPane,
  observedAt: number,
  activityHint?: TmuxWorkerActivityState,
): TmuxWorkerActivityState {
  const statusline = pane.signals?.statusline;
  if (statusline && isFresh(statusline.observedAt, observedAt)) {
    if (statusline.busy === true) return 'active';
    if (statusline.busy === false) return 'idle';
    const label = statusline.label?.toLowerCase();
    if (label && /busy|running|working|thinking|composing/u.test(label)) return 'active';
    if (label && /waiting|input-needed|approval-needed/u.test(label)) return 'waiting';
    if (label && /idle|ready|prompt|stopped/u.test(label)) return 'idle';
  }
  const hook = pane.signals?.hook;
  if (hook && isFresh(hook.observedAt, observedAt)) {
    const event = (hook.event ?? hook.label)?.toLowerCase();
    if (event && /waiting|input-needed|approval-needed/u.test(event)) return 'waiting';
    if (event && /stop|idle|ready|prompt/u.test(event)) return 'idle';
    return 'active';
  }
  const taskFile = pane.signals?.taskFile;
  if (taskFile && isFresh(taskFile.observedAt, observedAt)) {
    const status = taskFile.status?.toLowerCase();
    if (status && /waiting|input-needed|approval-needed/u.test(status)) return 'waiting';
    if (status && /done|complete|success|idle|ready/u.test(status)) return 'idle';
    return 'active';
  }
  const processSignal = pane.signals?.process;
  if (processSignal && isFresh(processSignal.observedAt, observedAt) && processSignal.active) {
    return 'active';
  }
  if (activityHint) return activityHint;
  if (pane.lastChangedAt != null) {
    const age = observedAt - pane.lastChangedAt;
    if (age <= PANE_RECENT_CHANGE_MS) return 'active';
    return 'idle';
  }
  return 'unknown';
}

function attentionReasonForRunnerState(
  state: TmuxWorkerActivityState | undefined,
): TmuxWorkerAttentionReason | undefined {
  if (state === 'waiting') return 'waiting';
  if (state === 'idle') return 'idle';
  return undefined;
}

function withAttention(
  status: TmuxWorkerSummary['status'],
  reason: TmuxWorkerAttentionReason | undefined,
): TmuxWorkerSummary['status'] {
  return reason ? { ...status, requiresAttention: true, attentionReason: reason } : status;
}

export function tmuxWorkerStatusFromPane(
  pane: NodeTmuxPane,
  observedAt: number,
  activityHint?: TmuxWorkerActivityState,
  runner?: string,
): TmuxWorkerSummary['status'] {
  const signals = pane.signals;
  const hook = signals?.hook;
  if (hook && isFresh(hook.observedAt, observedAt)) {
    const state = tmuxPaneActivityState(pane, observedAt, activityHint);
    return withAttention(
      {
        label: hook.label ?? 'hook event',
        source: 'hook',
        confidence: 'high',
        observedAt: hook.observedAt,
        state,
      },
      attentionReasonForRunnerState(state),
    );
  }

  const statusline = signals?.statusline;

  // ADR-032 Phase 3: a retired runner's ONLY authoritative liveness is the hook. Getting past the
  // fresh-hook return above means the hook is absent or stale — surface observability-degraded here,
  // BEFORE a fresh statusline/task-file/process signal below can mask the dead hook pipeline and
  // skip the degraded audit (stale AND fully-absent hooks both qualify). isRunnerPaneRetired scopes
  // this to hook-capable runners that don't need the busy-composer poll (Claude), so pane-only
  // runners and pane-fallback runners (Codex) stay on their pane path.
  if (runner && isRunnerPaneRetired(normalizeRunner(runner))) {
    const signal = hook ?? statusline;
    return withAttention(
      {
        label: signal?.label ?? 'observability liveness lapsed',
        source: hook ? 'hook' : statusline ? 'statusline' : 'tmux',
        confidence: 'low',
        ...(signal?.observedAt != null
          ? { observedAt: signal.observedAt, stale: true }
          : { observedAt }),
        state: 'stale',
      },
      'observability-degraded',
    );
  }

  if (statusline && isFresh(statusline.observedAt, observedAt)) {
    const state = tmuxPaneActivityState(pane, observedAt, activityHint);
    return withAttention(
      {
        label: statusline.label ?? 'statusline',
        source: 'statusline',
        confidence: 'high',
        observedAt: statusline.observedAt,
        state,
      },
      attentionReasonForRunnerState(state),
    );
  }

  const taskFile = signals?.taskFile;
  if (taskFile) {
    const fresh = isFresh(taskFile.observedAt, observedAt);
    const state = fresh ? tmuxPaneActivityState(pane, observedAt, activityHint) : 'stale';
    return withAttention(
      {
        label: taskFile.label ?? 'task signal',
        source: 'task-file',
        confidence: fresh ? 'medium' : 'low',
        ...(taskFile.observedAt != null ? { observedAt: taskFile.observedAt } : { observedAt }),
        ...(taskFile.observedAt != null && !fresh ? { stale: true } : {}),
        state,
      },
      fresh ? attentionReasonForRunnerState(state) : 'stale-signal',
    );
  }

  const processSignal = signals?.process;
  if (processSignal && isFresh(processSignal.observedAt, observedAt) && processSignal.active) {
    return {
      label: processSignal.label ?? 'process active',
      source: 'tmux',
      confidence: 'medium',
      observedAt: processSignal.observedAt,
      state: 'active',
    };
  }

  if (hook || statusline) {
    const signal = hook ?? statusline;
    return withAttention(
      {
        label: signal?.label ?? 'stale worker signal',
        source: hook ? 'hook' : 'statusline',
        confidence: 'low',
        ...(signal?.observedAt != null
          ? { observedAt: signal.observedAt, stale: true }
          : { observedAt }),
        state: 'stale',
      },
      'stale-signal',
    );
  }

  return {
    label: pane.command ? `${pane.command} in tmux` : 'tmux pane',
    source: 'tmux',
    confidence: 'medium',
    observedAt,
    state: tmuxPaneActivityState(pane, observedAt, activityHint),
  };
}

function slotSession(slot: PoolConfig['slots'][number]): string | undefined {
  return slot.session || slot.id;
}

interface SlotCorrelation {
  slotId?: string;
  runId?: string;
  familyId?: string;
  activityHint?: TmuxWorkerActivityState;
  /** Runner id of the correlated run — lets the status surface apply per-runner pane-retirement. */
  runner?: string;
  /**
   * ADR-032 Phase 3A: the tmux target/window/pane that actually runs the run's worker (its primary
   * agent context). A session hosts more than the worker — shell tabs, reviewer panes from other
   * runs — so the pane-retirement degraded alert must be scoped to the worker pane, or every pane
   * in the session inherits the runner and a stale shell fabricates a false degraded reading.
   */
  workerTarget?: string;
  workerWindow?: string;
  workerPaneId?: string;
}

/**
 * Does this pane belong to the correlated run's worker? Matches on the primary agent context's
 * target/pane/window (whichever the context recorded). When the worker location is unknown the
 * caller falls back to session-wide correlation — the pre-Phase-3A behavior — since we cannot do
 * better than "somewhere in this session".
 */
function paneIsWorkerContext(
  pane: NodeTmuxPane,
  correlation: SlotCorrelation | undefined,
): boolean {
  if (!correlation) return false;
  const { workerTarget, workerWindow, workerPaneId } = correlation;
  if (!workerTarget && !workerWindow && !workerPaneId) return true;
  if (workerTarget && pane.target === workerTarget) return true;
  // A recorded tmux pane ID (%N) is the most specific worker locator. Split panes share a
  // window, so a window-level match would mislabel a sibling pane — when a true pane id is
  // known, require exact pane-id equality and do NOT fall back to the window. Agent contexts
  // often persist a numeric pane INDEX ("0") instead, which is not comparable to inventory
  // %-ids and is not stable across pane churn — treat it as absent and use the window match.
  if (workerPaneId && workerPaneId.startsWith('%')) {
    return Boolean(pane.paneId && pane.paneId === workerPaneId);
  }
  if (workerWindow && pane.window === workerWindow) return true;
  return false;
}

/**
 * True only when the correlation names this exact pane (worker target or `%N` pane id). Unlike
 * paneIsWorkerContext there is no session or window fallback: a review context records only its
 * session, and a window holds split siblings, so neither identifies the pane the runner is in.
 */
function paneIsLocatedWorker(
  pane: NodeTmuxPane,
  correlation: SlotCorrelation | undefined,
): boolean {
  if (!correlation) return false;
  if (correlation.workerTarget && pane.target === correlation.workerTarget) return true;
  return Boolean(
    correlation.workerPaneId?.startsWith('%') && pane.paneId === correlation.workerPaneId,
  );
}

function runActivityHint(run: Run | undefined): TmuxWorkerActivityState | undefined {
  if (!run) return undefined;
  return WAITING_RUN_STATUSES.has(run.status) ? 'waiting' : 'active';
}

function slotActivityHint(
  slot: FleetStatus['slots'][number] | undefined,
): TmuxWorkerActivityState | undefined {
  if (!slot?.currentRunId) return undefined;
  if (slot.lifecycle === 'busy') return 'active';
  if (slot.lifecycle === 'held' || slot.lifecycle === 'manual') return 'waiting';
  return undefined;
}

export function buildSessionCorrelation(
  pools: PoolConfig[],
  fleet: FleetStatus,
  activeRuns: Run[] = [],
): Map<string, Map<string, SlotCorrelation>> {
  const fleetBySlot = new Map(fleet.slots.map((slot) => [slot.slot, slot]));
  const activeRunBySlot = new Map<string, Run>();
  const activeRunById = new Map<string, Run>();
  for (const run of activeRuns) {
    if (run.slotId && !activeRunBySlot.has(run.slotId)) activeRunBySlot.set(run.slotId, run);
    activeRunById.set(run.id, run);
  }
  const byMachine = new Map<string, Map<string, SlotCorrelation>>();
  for (const pool of pools) {
    if (!byMachine.has(pool.machine)) byMachine.set(pool.machine, new Map());
    const machineSessions = byMachine.get(pool.machine)!;
    for (const slot of pool.slots) {
      const session = slotSession(slot);
      if (!session || machineSessions.has(session)) continue;
      const fleetSlot = fleetBySlot.get(slot.id);
      const activeRun = activeRunBySlot.get(slot.id);
      const runId = fleetSlot?.currentRunId ?? activeRun?.id;
      const familyId = fleetSlot?.currentFamilyId ?? activeRun?.familyId;
      const activityHint = slotActivityHint(fleetSlot) ?? runActivityHint(activeRun);
      // Runner + worker pane MUST come from the same run the runId points at — sourcing runner from
      // activeRun while runId points at fleetSlot.currentRunId could label panes with the wrong
      // runner. Prefer the run whose id === runId; fall back to the slot's active run.
      const correlatedRun = (runId ? activeRunById.get(runId) : undefined) ?? activeRun;
      const runner = correlatedRun?.metrics?.runner;
      // The worker context's role is the flow's PRIMARY role (`dev`, `fix-bug`, `review`, …), not
      // the literal string `'primary'` — matching `'primary'` never hits a real context and every
      // pane falls back to session-wide attribution. Resolve the flow's primary role (mirroring
      // selectAgentContext), keeping the literal `'primary'` alias only as a fallback.
      const primaryFlowRole = correlatedRun
        ? primaryRoleForFlow(correlatedRun.flowType)
        : undefined;
      const workerTargetCtx = correlatedRun?.agentContexts?.find(
        (ctx) => ctx.role === primaryFlowRole || ctx.role === 'primary',
      )?.target;
      // Only a true tmux pane ID (%N) can be compared against node inventory pane ids. Dispatch
      // records it in `paneId` (`pane` holds the index); numeric indexes fall back to window
      // matching in paneIsWorkerContext.
      const workerPaneId = [workerTargetCtx?.paneId, workerTargetCtx?.pane].find((id) =>
        id?.startsWith('%'),
      );
      machineSessions.set(session, {
        slotId: slot.id,
        ...(runId ? { runId } : {}),
        ...(familyId ? { familyId } : {}),
        ...(activityHint ? { activityHint } : {}),
        ...(runner ? { runner } : {}),
        ...(workerTargetCtx?.target ? { workerTarget: workerTargetCtx.target } : {}),
        ...(workerTargetCtx?.window ? { workerWindow: workerTargetCtx.window } : {}),
        ...(workerPaneId ? { workerPaneId } : {}),
      });
    }
  }
  for (const run of activeRuns) {
    if (!run.reviewWorkspace || run.reviewWorkspace.cleanedAt) continue;
    const machine = run.reviewWorkspace.machine;
    if (!byMachine.has(machine)) byMachine.set(machine, new Map());
    byMachine
      .get(machine)!
      .set(reviewWorkspaceShellSession(run), { runId: run.id, familyId: run.familyId });
    for (const context of run.agentContexts ?? []) {
      if (!context.target?.session) continue;
      byMachine.get(machine)!.set(context.target.session, {
        runId: run.id,
        familyId: run.familyId,
        activityHint: runActivityHint(run),
        runner: context.runner ?? undefined,
      });
    }
  }
  return byMachine;
}

export function tmuxWorkerFromNodePane(params: {
  nodeId: string;
  pane: NodeTmuxPane;
  observedAt: number;
  correlation?: SlotCorrelation;
}): TmuxWorkerSummary {
  const { nodeId, pane, observedAt, correlation } = params;
  const processRunnerIds = runnerIdsMatchingPaneCommand(pane.command);
  // linkedRunner tells clients which runner a pane runs, so it needs positive pane identity.
  const linkedRunner = paneIsLocatedWorker(pane, correlation) ? correlation?.runner : undefined;
  return {
    ref: {
      nodeId,
      session: pane.session,
      window: pane.window,
      ...(pane.windowName ? { windowName: pane.windowName } : {}),
      pane: pane.pane,
      ...(pane.paneId ? { paneId: pane.paneId } : {}),
      target: pane.target,
    },
    ...(pane.title ? { title: pane.title } : {}),
    ...(pane.cwd ? { cwd: pane.cwd } : {}),
    ...(pane.command ? { command: pane.command } : {}),
    ...(processRunnerIds.length > 0 ? { processRunnerIds } : {}),
    ...(pane.pid != null ? { pid: pane.pid } : {}),
    canEndSession:
      !correlation &&
      /^%\d+$/.test(pane.paneId ?? '') &&
      Number.isSafeInteger(pane.pid) &&
      (pane.pid ?? 0) > 0,
    ...(pane.width != null ? { width: pane.width } : {}),
    ...(pane.height != null ? { height: pane.height } : {}),
    ...(pane.active != null ? { active: pane.active } : {}),
    ...(correlation?.slotId ? { linkedSlotId: correlation.slotId } : {}),
    ...(correlation?.runId ? { linkedRunId: correlation.runId } : {}),
    ...(linkedRunner ? { linkedRunner } : {}),
    ...(correlation?.familyId ? { linkedFamilyId: correlation.familyId } : {}),
    ...(pane.branch ? { branch: pane.branch } : {}),
    ...(pane.lastChangedAt != null ? { lastChangedAt: pane.lastChangedAt } : {}),
    status: tmuxWorkerStatusFromPane(
      pane,
      observedAt,
      correlation?.activityHint,
      // ADR-032 Phase 3A: only the worker's own pane inherits the runner for pane-retirement
      // scoping. Other panes in the session (shell tabs, reviewer panes) stay runner-neutral so a
      // stale non-worker pane cannot raise a false observability-degraded alert.
      paneIsWorkerContext(pane, correlation) ? correlation?.runner : undefined,
    ),
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function globMatches(pattern: string, value: string | undefined): boolean {
  if (value == null) return false;
  const source = [...pattern]
    .map((char) => {
      if (char === '*') return '.*';
      if (char === '?') return '.';
      return escapeRegex(char);
    })
    .join('');
  return new RegExp(`^${source}$`).test(value);
}

function ruleMatchesWorker(rule: TmuxWorkerFilterRule, worker: TmuxWorkerSummary): boolean {
  const fields: Array<[keyof TmuxWorkerFilterRule, string | undefined]> = [
    ['nodeId', worker.ref.nodeId],
    ['session', worker.ref.session],
    ['target', worker.ref.target],
    ['windowName', worker.ref.windowName],
    ['pane', worker.ref.pane],
    ['paneId', worker.ref.paneId],
    ['title', worker.title],
    ['cwd', worker.cwd],
    ['command', worker.command],
    ['linkedSlotId', worker.linkedSlotId],
    ['linkedRunId', worker.linkedRunId],
    ['linkedFamilyId', worker.linkedFamilyId],
  ];
  let sawField = false;
  for (const [field, value] of fields) {
    const pattern = rule[field];
    if (typeof pattern !== 'string' || pattern.length === 0) continue;
    sawField = true;
    if (!globMatches(pattern, value)) return false;
  }
  return sawField;
}

function anyRuleMatchesWorker(
  rules: TmuxWorkerFilterRule[] | undefined,
  worker: TmuxWorkerSummary,
): boolean {
  return Boolean(rules?.some((rule) => ruleMatchesWorker(rule, worker)));
}

export function tmuxWorkerAllowedByConfig(
  config: TmuxWorkerFilterConfig | undefined,
  worker: TmuxWorkerSummary,
): boolean {
  if (!config) return true;
  if (anyRuleMatchesWorker(config.exclude, worker)) return false;
  if (!config.include || config.include.length === 0) return true;
  return anyRuleMatchesWorker(config.include, worker);
}

function filterWorkersByConfig(
  workers: TmuxWorkerSummary[],
  config: TmuxWorkerFilterConfig | undefined,
): { workers: TmuxWorkerSummary[]; hiddenWorkers: number } {
  if (!config) return { workers, hiddenWorkers: 0 };
  const visible = workers.filter((worker) => tmuxWorkerAllowedByConfig(config, worker));
  return { workers: visible, hiddenWorkers: workers.length - visible.length };
}

function summarizeTmuxWorkers(workers: TmuxWorkerSummary[]): TmuxWorkerNodeSummary {
  const summary: TmuxWorkerNodeSummary = {
    panes: workers.length,
    active: 0,
    waiting: 0,
    idle: 0,
    stale: 0,
    unknown: 0,
  };
  for (const worker of workers) {
    const state = worker.status.state ?? 'unknown';
    summary[state] += 1;
  }
  return summary;
}

export function rememberNodeTmuxPaneSnapshot(params: {
  nodeId: string;
  observedAt: number;
  panes: NodeTmuxPane[];
}): void {
  nodeTmuxPaneSnapshots.set(params.nodeId, {
    observedAt: params.observedAt,
    panes: params.panes,
    connection: getNode(params.nodeId),
  });
  publishWorkerResources(params.nodeId);
  scheduleWorkerStatusExpiry(params.nodeId, params.panes);
}

function freshNodeTmuxPaneSnapshot(nodeId: string, now: number): NodeTmuxPane[] | null {
  const snapshot = nodeTmuxPaneSnapshots.get(nodeId);
  if (!snapshot || snapshot.connection !== getNode(nodeId)) return null;
  if (now - snapshot.observedAt > NODE_TMUX_PUSH_SNAPSHOT_FRESH_MS) return null;
  return snapshot.panes;
}

function staleNodeTmuxPaneSnapshot(nodeId: string, now: number): NodeTmuxPane[] | null {
  const snapshot = nodeTmuxPaneSnapshots.get(nodeId);
  if (!snapshot || snapshot.connection !== getNode(nodeId)) return null;
  if (now - snapshot.observedAt > NODE_TMUX_STALE_FALLBACK_MAX_MS) return null;
  return snapshot.panes;
}

function normalizeNodeTmuxPanesResult(payload: unknown): NodeTmuxPane[] {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !Array.isArray((payload as NodeTmuxPanesResult).panes)
  ) {
    throw new Error('node tmux.panes returned invalid payload');
  }
  return (payload as NodeTmuxPanesResult).panes;
}

function normalizeNodeTmuxPaneArray(payload: unknown): NodeTmuxPane[] {
  if (!Array.isArray(payload)) {
    throw new Error('node tmux worker update returned invalid panes payload');
  }
  return payload as NodeTmuxPane[];
}

async function listNodeWorkers(params: {
  nodeId: string;
  connected: boolean;
  observedAt: number;
  sessionCorrelation: Map<string, SlotCorrelation> | undefined;
  resolveConfig: () => TmuxWorkerFilterConfig | undefined;
  requestPanes: (nodeId: string) => Promise<NodeTmuxPane[]>;
}): Promise<TmuxWorkerNodeResult> {
  const { nodeId, connected, observedAt, sessionCorrelation, resolveConfig, requestPanes } = params;
  if (!connected) {
    return {
      nodeId,
      connected: false,
      ok: false,
      observedAt,
      workers: [],
      summary: summarizeTmuxWorkers([]),
      error: `node ${nodeId} is not connected`,
    };
  }

  try {
    const tmuxWorkerConfig = resolveConfig();
    const panes = await requestPanes(nodeId);
    const allWorkers = panes.map((pane) =>
      tmuxWorkerFromNodePane({
        nodeId,
        pane,
        observedAt,
        correlation: sessionCorrelation?.get(pane.session),
      }),
    );
    const excludedSessions = new Set(
      allWorkers
        .filter(
          (worker) => tmuxWorkerConfig && !tmuxWorkerAllowedByConfig(tmuxWorkerConfig, worker),
        )
        .map((worker) => worker.ref.session),
    );
    for (const worker of allWorkers)
      if (excludedSessions.has(worker.ref.session)) worker.canEndSession = false;
    const filtered = filterWorkersByConfig(allWorkers, tmuxWorkerConfig);
    return {
      nodeId,
      connected: true,
      ok: true,
      observedAt,
      workers: filtered.workers,
      summary: summarizeTmuxWorkers(filtered.workers),
      ...(filtered.hiddenWorkers > 0 ? { hiddenWorkers: filtered.hiddenWorkers } : {}),
    };
  } catch (error) {
    // Expected degraded-node path: inventory must surface node errors instead of
    // collapsing them into an empty worker list (R-033-02).
    return {
      nodeId,
      connected: true,
      ok: false,
      observedAt,
      workers: [],
      summary: summarizeTmuxWorkers([]),
      error: (error as Error).message,
    };
  }
}

export async function buildTmuxWorkerListFromSources(params: {
  pools: PoolConfig[];
  fleet: FleetStatus;
  nodeIds: string[];
  connectedNodeIds: Set<string>;
  activeRuns?: Run[];
  includeDisconnected?: boolean;
  observedAt: number;
  requestPanes: (nodeId: string) => Promise<NodeTmuxPane[]>;
}): Promise<TmuxWorkerListResult> {
  const includeDisconnected = params.includeDisconnected ?? true;
  const sessionCorrelation = buildSessionCorrelation(params.pools, params.fleet, params.activeRuns);
  const poolsByMachine = new Map<string, PoolConfig[]>();
  for (const pool of params.pools) {
    const group = poolsByMachine.get(pool.machine) ?? [];
    group.push(pool);
    poolsByMachine.set(pool.machine, group);
  }
  const nodes = await Promise.all(
    Array.from(new Set(params.nodeIds))
      .sort()
      .filter((nodeId) => includeDisconnected || params.connectedNodeIds.has(nodeId))
      .map((nodeId) =>
        listNodeWorkers({
          nodeId,
          connected: params.connectedNodeIds.has(nodeId),
          observedAt: params.observedAt,
          sessionCorrelation: sessionCorrelation.get(nodeId),
          resolveConfig: () =>
            resolveMachinePoolConfig(poolsByMachine.get(nodeId) ?? [], nodeId)?.tmuxWorkers,
          requestPanes: params.requestPanes,
        }),
      ),
  );

  return {
    observedAt: params.observedAt,
    nodes,
    workers: nodes.flatMap((node) => node.workers),
    ...(nodes.some((node) => (node.hiddenWorkers ?? 0) > 0)
      ? { hiddenWorkers: nodes.reduce((total, node) => total + (node.hiddenWorkers ?? 0), 0) }
      : {}),
  };
}

type WorkerControlRef = Pick<TmuxWorkerRef, 'nodeId' | 'session' | 'target'>;

export function assertTmuxWorkerControlAllowed(worker: WorkerControlRef): Promise<void>;
export function assertTmuxWorkerControlAllowed(
  worker: WorkerControlRef,
  exactSession: true,
): Promise<NodeTmuxPane>;
export async function assertTmuxWorkerControlAllowed(
  worker: WorkerControlRef,
  exactSession?: true,
): Promise<NodeTmuxPane | void> {
  const pools = await loadPoolConfigs();
  const pool = resolveMachinePoolConfig(pools, worker.nodeId);
  if (!pool?.tmuxWorkers && !exactSession) return;

  const node = getNode(worker.nodeId);
  if (!node) throw new Error(`node ${worker.nodeId} is not connected`);
  const payload = await sendNodeRequest(node, 'tmux.panes', {}, { timeout: TMUX_PANES_TIMEOUT_MS });
  const pane = normalizeNodeTmuxPanesResult(payload).find(
    (pane) => (pane.paneId || pane.target) === worker.target && pane.session === worker.session,
  );
  if (!pane)
    throw new Error(
      exactSession
        ? 'worker target is not present in the selected tmux session'
        : 'worker target is not present in current tmux inventory',
    );
  if (pool?.tmuxWorkers) {
    const fleet = await loadFleetStatus();
    const correlation = buildSessionCorrelation(pools, fleet, correlationRuns())
      .get(worker.nodeId)
      ?.get(pane.session);
    const summary = tmuxWorkerFromNodePane({
      nodeId: worker.nodeId,
      pane,
      observedAt: Date.now(),
      correlation,
    });
    if (!tmuxWorkerAllowedByConfig(pool.tmuxWorkers, summary))
      throw new Error(FILTERED_WORKER_ERROR);
  }
  if (exactSession) return pane;
}

export async function tmuxWorkerList(
  params: TmuxWorkerListParams = {},
): Promise<TmuxWorkerListResult> {
  const observedAt = Date.now();
  const [allPools, fleet] = await Promise.all([loadPoolConfigs(), loadFleetStatus()]);
  const requestedMachines = new Set(params.machines ?? []);
  if (params.machine) requestedMachines.add(params.machine);
  const pools =
    requestedMachines.size > 0
      ? allPools.filter((pool) => requestedMachines.has(pool.machine))
      : allPools;
  const activeRuns = correlationRuns();
  const connectedMachines = getAllNodes()
    .map((node) => node.machine)
    .filter((machine) => getNode(machine)?.ws.readyState === 1);
  const connectedNodeIds = new Set(connectedMachines);
  const nodeIds = workerDiscoveryNodeIds(pools, connectedNodeIds, requestedMachines);

  return buildTmuxWorkerListFromSources({
    pools,
    fleet,
    activeRuns,
    nodeIds,
    connectedNodeIds,
    includeDisconnected: params.includeDisconnected,
    observedAt,
    requestPanes: async (nodeId) => {
      const cached = freshNodeTmuxPaneSnapshot(nodeId, observedAt);
      if (cached) {
        scheduleWorkerStatusExpiry(nodeId, cached);
        return cached;
      }
      const stale = staleNodeTmuxPaneSnapshot(nodeId, observedAt);
      const node = getNode(nodeId);
      if (!node) throw new Error(`node ${nodeId} is not connected`);
      try {
        const payload = await sendNodeRequest(
          node,
          'tmux.panes',
          {},
          {
            timeout: TMUX_PANES_TIMEOUT_MS,
          },
        );
        if (getNode(nodeId) !== node)
          throw new Error('Node connection changed during worker inventory read');
        const panes = normalizeNodeTmuxPanesResult(payload);
        scheduleWorkerStatusExpiry(nodeId, panes);
        return panes;
      } catch (error) {
        // Live tmux.panes can block for the full timeout under load. Prefer a
        // degraded stale push snapshot over an empty inventory row.
        if (stale && getNode(nodeId) === node) {
          scheduleWorkerStatusExpiry(nodeId, stale);
          return stale;
        }
        throw error;
      }
    },
  });
}

/** Configuration is not evidence of a worker source. Named reads remain strict. */
export function workerDiscoveryNodeIds(
  pools: readonly PoolConfig[],
  connectedNodeIds: ReadonlySet<string>,
  requested: ReadonlySet<string>,
): string[] {
  if (requested.size) return [...requested];
  const enabled = new Set(
    pools.filter((pool) => pool.slots.some((slot) => slot.enabled)).map((pool) => pool.machine),
  );
  return [...connectedNodeIds].filter((machine) => enabled.has(machine));
}

/** Shared reads use producer-owned snapshots, never the imperative collector or age fallback. */
export async function tmuxWorkerObservedList(
  params: TmuxWorkerListParams = {},
): Promise<TmuxWorkerListResult> {
  const [allPools, fleet] = await Promise.all([loadPoolConfigs(), loadFleetStatus()]);
  const requested = new Set(params.machines ?? []);
  if (params.machine) requested.add(params.machine);
  const pools = allPools.filter((pool) => !requested.size || requested.has(pool.machine));
  const nodeIds = workerDiscoveryNodeIds(
    pools,
    new Set(
      getAllNodes()
        .map((node) => node.machine)
        .filter((machine) => getNode(machine)?.ws.readyState === 1),
    ),
    requested,
  );
  const admitted = new Map<string, AdmittedWorkerSource>();
  const unavailable = new Map<string, GatewayMethodError>();
  for (const nodeId of nodeIds) {
    try {
      admitted.set(nodeId, requireWorkerObservation(nodeId));
    } catch (error) {
      // A named source stays an error. In the all-nodes read, a node without a current
      // observation gets its own failed row instead of emptying every node's inventory.
      if (requested.has(nodeId) || !(error instanceof GatewayMethodError)) throw error;
      unavailable.set(nodeId, error);
    }
  }
  const result = await buildTmuxWorkerListFromSources({
    pools,
    fleet,
    activeRuns: correlationRuns(),
    nodeIds,
    connectedNodeIds: new Set(
      nodeIds.filter((nodeId) => admitted.has(nodeId) || getNode(nodeId)?.ws.readyState === 1),
    ),
    includeDisconnected: params.includeDisconnected,
    observedAt: Date.now(),
    requestPanes: async (nodeId) => {
      const source = admitted.get(nodeId);
      // A connected node without a current observation: its row carries the reason.
      if (!source) throw unavailable.get(nodeId)!;
      assertWorkerObservationCurrent(source);
      scheduleWorkerStatusExpiry(nodeId, source.panes);
      return source.panes;
    },
  });
  for (const source of admitted.values()) assertWorkerObservationCurrent(source);
  return result;
}

export async function buildTmuxWorkerUpdateFromNodeSnapshot(payload: {
  machine: string;
  observedAt?: number;
  panes?: unknown;
}): Promise<TmuxWorkerListResult> {
  if (!payload.machine) throw new Error('node tmux worker update missing machine');
  const panes = normalizeNodeTmuxPaneArray(payload.panes);
  rememberNodeTmuxPaneSnapshot({
    nodeId: payload.machine,
    observedAt: payload.observedAt ?? Date.now(),
    panes,
  });
  return tmuxWorkerList({ includeDisconnected: true });
}

/** Admin-only, explicit session termination. Managed work uses its run/slot lifecycle instead. */
export async function tmuxWorkerEndSession(params: TmuxWorkerEndSessionParams): Promise<OkResult> {
  const argv = endTmuxSessionArgv(params);
  const { worker, expectedPid } = params;
  const [pools, fleet] = await Promise.all([loadPoolConfigs(), loadFleetStatus()]);
  const correlations = buildSessionCorrelation(pools, fleet, correlationRuns()).get(worker.nodeId);
  if (correlations?.has(worker.session))
    throw new Error(
      'This session belongs to a Farmslot workspace. Open that workspace to stop its run.',
    );
  const node = getNode(worker.nodeId);
  if (!node) throw new Error(`Node ${worker.nodeId} is not connected`);
  const panes = normalizeNodeTmuxPanesResult(
    await sendNodeRequest(node, 'tmux.panes', {}, { timeout: TMUX_PANES_TIMEOUT_MS }),
  );
  if (
    !panes.some(
      (pane) =>
        pane.paneId === worker.paneId &&
        pane.session === worker.session &&
        pane.target === worker.target &&
        pane.pid === expectedPid,
    )
  )
    throw new Error('Session changed; refresh before ending it');
  const config = resolveMachinePoolConfig(pools, worker.nodeId)?.tmuxWorkers;
  if (
    config &&
    panes
      .filter((pane) => pane.session === worker.session)
      .some(
        (pane) =>
          !tmuxWorkerAllowedByConfig(
            config,
            tmuxWorkerFromNodePane({ nodeId: worker.nodeId, pane, observedAt: Date.now() }),
          ),
      )
  )
    throw new Error('Session contains panes excluded by the machine configuration');
  const result = (await sendNodeRequest(
    node,
    'exec',
    { argv, timeout: 10_000 },
    { timeout: 15_000 },
  )) as ExecResult;
  if (result.exitCode !== 0) throw new Error(result.stderr || 'Could not end the session');
  const confirmation = JSON.parse(result.stdout);
  if (confirmation.ok !== true) throw new Error('Session termination was not confirmed');
  nodeTmuxPaneSnapshots.delete(worker.nodeId);
  scheduleWorkerStatusExpiry(worker.nodeId, []);
  publishWorkerResources(worker.nodeId);
  return { ok: true };
}
