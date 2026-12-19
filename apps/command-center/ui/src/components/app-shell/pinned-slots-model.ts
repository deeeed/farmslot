import {
  type CopilotRuntimeSession,
  hasUnsettledRunExecution,
  isTerminalRunStatus,
  type RunListRow,
  type SlotStatus,
  type TmuxWorkerSummary,
} from '@farmslot/protocol';

import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import {
  COPILOT_PIN_KEY,
  isCopilotNativePin,
  type PinnedRunPreference,
  type PinnedSlotPreference,
  pinnedWorkspaceKey,
  type PinnedWorkspacePreference,
} from '../../utils/pinned-slots.js';
import {
  isPinnedNativeSessionVisible,
  type PinnedNativeSessionDisplay,
  pinnedNativeSessionStatusColor,
} from '../app-shell-nav-model.js';
import { runStatusColor } from '../runs/run-display-primitives.js';

import type { AppShellHost } from './types.js';

/** Saved pins, minus Co-Pilot's own pins while the #1 Co-Pilot shortcut stands in for them. */
export function nonCopilotPinnedWorkspaces(
  host: Pick<AppShellHost, 'pinnedSlots' | 'pinnedCopilotSession'>,
  shortcutShown: boolean,
): PinnedWorkspacePreference[] {
  if (!shortcutShown) return host.pinnedSlots;
  return host.pinnedSlots.filter((pin) => !isCopilotNativePin(pin, host.pinnedCopilotSession));
}

export function filteredPinnedSlots(
  host: Pick<
    AppShellHost,
    'pinnedSlots' | 'pinnedCopilotSession' | 'globalFilters' | 'fleetSlots' | 'runs'
  >,
  shortcutShown: boolean,
): PinnedWorkspacePreference[] {
  const pins = nonCopilotPinnedWorkspaces(host, shortcutShown);
  const { projects, machines } = host.globalFilters;
  if (projects.length === 0 && machines.length === 0) return pins;
  const localGatewayMachine = resolveLocalGatewayMachine(host.fleetSlots);
  return pins.filter((pin) => {
    if ('nativeSessionId' in pin) {
      return isPinnedNativeSessionVisible(pin, host.globalFilters, localGatewayMachine);
    }
    const workspace =
      'runId' in pin
        ? host.runs.find((run) => run.id === pin.runId)
        : host.fleetSlots.find((slot) => slot.slot === pin.slotId);
    if (!workspace) return false;
    const machine = 'machine' in workspace ? workspace.machine : workspace.reviewWorkspace?.machine;
    if (projects.length > 0 && !projects.includes(workspace.project)) return false;
    if (machines.length > 0 && (!machine || !machines.includes(machine))) return false;
    return true;
  });
}

export function tmuxWorkerRank(worker: TmuxWorkerSummary): number {
  const state = worker.status.state;
  const source = worker.status.source;
  const isRunnerSignal = source === 'hook' || source === 'statusline' || source === 'task-file';
  const signalScore = isRunnerSignal && !worker.status.stale ? 1000 : 0;
  const stateScore =
    state === 'active'
      ? 500
      : state === 'waiting'
        ? 400
        : state === 'stale'
          ? 300
          : state === 'idle'
            ? 100
            : 0;
  const attentionScore = worker.status.requiresAttention ? 800 : 0;
  const activePaneScore = worker.active ? 20 : 0;
  return signalScore + attentionScore + stateScore + activePaneScore;
}

export function tmuxWorkerForSlot(
  tmuxWorkers: TmuxWorkerSummary[],
  slot: SlotStatus | undefined,
): TmuxWorkerSummary | null {
  if (!slot) return null;
  const workers = tmuxWorkers.filter(
    (worker) =>
      worker.linkedSlotId === slot.slot ||
      (worker.ref.nodeId === slot.machine && worker.ref.session === slot.slot),
  );
  return (
    workers.sort(
      (a, b) =>
        tmuxWorkerRank(b) - tmuxWorkerRank(a) || (b.lastChangedAt ?? 0) - (a.lastChangedAt ?? 0),
    )[0] ?? null
  );
}

export function pinnedSlotWorkerStatus(worker: TmuxWorkerSummary | null): string {
  if (!worker) return 'unknown';
  const source = worker.status.source;
  const state = worker.status.state;
  const isRunnerSignal = source === 'hook' || source === 'statusline' || source === 'task-file';
  if (isRunnerSignal && !worker.status.stale && worker.status.confidence !== 'low') {
    return state ?? 'unknown';
  }
  if (source === 'tmux') {
    if (state === 'active' || state === 'waiting' || state === 'stale') return state;
    if (state === 'idle') return 'unknown';
  }
  return 'unknown';
}

export function pinnedSlotWorkerColor(status: string): string {
  if (status === 'needs attention') return '#ffcc00';
  if (status === 'active') return '#00ff88';
  if (status === 'waiting') return '#ffcc00';
  if (status === 'idle') return '#8888a0';
  if (status === 'stale') return '#f97316';
  return '#777';
}

export function pinnedSlotNeedsAttention(worker: TmuxWorkerSummary | null): boolean {
  return worker?.status.requiresAttention === true;
}

export function pinnedSlotWorkerTitle(worker: TmuxWorkerSummary | null): string {
  if (!worker) return 'No retained structured runner signal for this slot';
  const signal = `${worker.status.source}/${worker.status.confidence}`;
  const attention = worker.status.requiresAttention
    ? ` · needs attention (${worker.status.attentionReason ?? 'runner stopped'})`
    : '';
  if (worker.status.source === 'tmux') {
    return `${worker.status.label} · ${signal} · tmux pane detected; no activity signal${attention}`;
  }
  if (worker.status.source === 'inferred') {
    return `${worker.status.label} · ${signal} · inferred, not a runner signal${attention}`;
  }
  return `${worker.status.label} · ${signal}${attention}`;
}

export type PinnedSlotViewHost = Pick<
  AppShellHost,
  'fleetSlots' | 'runs' | 'tmuxWorkers' | 'route' | 'slotParam' | 'terminalRunParam' | 'runParam'
>;

export function pinnedSlotRun(
  host: Pick<AppShellHost, 'runs' | 'route' | 'runParam'>,
  slotId: string,
  currentRunId?: string | null,
  slotBusy = false,
): RunListRow | null {
  if (currentRunId) {
    const current = host.runs.find((candidate) => candidate.id === currentRunId);
    // During a slot's run transition, current_run_id can still point at the
    // PREVIOUS (terminal) run while the slot is already busy preparing the
    // next one. Rendering that done run's "complete" pipeline on a busy slot
    // is misleading, so skip it and fall through to the active-run match.
    if (current && !(slotBusy && isTerminalRunStatus(current.status))) return current;
  }
  if (host.route === 'run') {
    const selected = host.runs.find(
      (candidate) => candidate.id === host.runParam && candidate.slotId === slotId,
    );
    if (selected) return selected;
  }
  return (
    host.runs.find(
      (candidate) => candidate.slotId === slotId && hasUnsettledRunExecution(candidate),
    ) ?? null
  );
}

export interface PinnedSlotShortcutView {
  slotId?: string;
  runId?: string;
  slot?: SlotStatus;
  run: RunListRow | null;
  selected: boolean;
  worker: TmuxWorkerSummary | null;
  displayLabel: string;
  needsAttention: boolean;
  workerStatus: string;
  statusColor: string;
  machine?: string;
  href: string;
  workerTitle: string;
}

function resolvePinnedSlotHref(
  slotId: string | undefined,
  runId: string | undefined,
  run: RunListRow | null,
): string {
  if (runId) {
    return !run?.reviewWorkspace || run.reviewWorkspace.cleanedAt
      ? `#run/${encodeURIComponent(runId)}`
      : `#terminal?run=${encodeURIComponent(runId)}`;
  }
  return `#slot/${slotId}${run ? `?runId=${encodeURIComponent(run.id)}` : ''}`;
}

function resolvePinnedSlotDisplayStatus(
  runId: string | undefined,
  run: RunListRow | null,
  worker: TmuxWorkerSummary | null,
): { needsAttention: boolean; workerStatus: string; statusColor: string } {
  const needsAttention =
    pinnedSlotNeedsAttention(worker) ||
    Boolean(runId && run?.decisions?.some((decision) => !decision.resolvedAt));
  const attention = needsAttention ? 'needs attention' : '';
  // A run pin keeps its status and names the attention, so the yellow dot is never the only cue.
  const workerStatus = runId
    ? [run?.status ?? 'unavailable', attention].filter(Boolean).join(' · ')
    : attention || pinnedSlotWorkerStatus(worker);
  const statusColor = needsAttention
    ? '#ffcc00'
    : runId && run
      ? runStatusColor(run.status)
      : pinnedSlotWorkerColor(workerStatus);
  return { needsAttention, workerStatus, statusColor };
}

function isPinnedSlotSelected(
  host: PinnedSlotViewHost,
  slotId: string | undefined,
  runId: string | undefined,
  run: RunListRow | null,
): boolean {
  return (
    (host.route === 'slot' && slotId === host.slotParam) ||
    (host.route === 'terminal' && runId === host.terminalRunParam) ||
    (host.route === 'run' && Boolean(run) && run?.id === host.runParam)
  );
}

export function resolvePinnedSlotShortcutView(
  host: PinnedSlotViewHost,
  pin: PinnedSlotPreference | PinnedRunPreference,
): PinnedSlotShortcutView {
  const slotId = 'slotId' in pin ? pin.slotId : undefined;
  const runId = 'runId' in pin ? pin.runId : undefined;
  const slot = host.fleetSlots.find((candidate) => candidate.slot === slotId);
  const run = runId
    ? (host.runs.find((candidate) => candidate.id === runId) ?? null)
    : pinnedSlotRun(host, slotId!, slot?.currentRunId, slot?.lifecycle === 'busy');
  const worker = runId
    ? (host.tmuxWorkers.find((candidate) => candidate.linkedRunId === runId) ?? null)
    : tmuxWorkerForSlot(host.tmuxWorkers, slot);
  const displayLabel =
    pin.label?.trim() || (runId ? run?.ticketOrPr || `Review ${runId.slice(0, 8)}` : slotId || '');
  const status = resolvePinnedSlotDisplayStatus(runId, run, worker);
  return {
    slotId,
    runId,
    slot,
    run,
    selected: isPinnedSlotSelected(host, slotId, runId, run),
    worker,
    displayLabel,
    ...status,
    machine: slot?.machine ?? run?.reviewWorkspace?.machine,
    href: resolvePinnedSlotHref(slotId, runId, run),
    workerTitle: pinnedSlotWorkerTitle(worker),
  };
}

/**
 * Rollover-safe Co-Pilot shortcut: keyed to the runtime, never to one native session ID. Attention
 * covers a failed runtime and a conversation waiting on the operator (approval, question, or an
 * unanswered card), as observed by the Co-Pilot alert stream.
 */
export function resolveCopilotPinnedShortcutView(
  host: Pick<
    AppShellHost,
    | 'featureFlags'
    | 'shownWorkspaceAccess'
    | 'route'
    | 'nativeSessionParam'
    | 'connection'
    | 'copilotNeedsAttention'
  > & { pinnedCopilotSession: CopilotRuntimeSession | null },
  statusLoading = false,
): PinnedNativeSessionDisplay | null {
  if (!host.featureFlags.copilot || host.shownWorkspaceAccess !== 'farm') return null;
  const copilot = host.pinnedCopilotSession;
  const status =
    copilot?.status ??
    (statusLoading ? 'checking' : host.connection === 'connected' ? 'unavailable' : 'offline');
  const needsAttention =
    status === 'failed' || status === 'ambiguous' || host.copilotNeedsAttention;
  return {
    displayLabel: 'Co-Pilot',
    summary: copilot
      ? [copilot.runner, copilot.model, copilot.effort].filter(Boolean).join(' · ')
      : '',
    statusLabel: needsAttention ? `${status} · needs attention` : status,
    statusColor: needsAttention ? '#ffcc00' : pinnedNativeSessionStatusColor(status),
    needsAttention,
    badge: 'Co-Pilot',
    href: '#copilot',
    selected: host.route === 'copilot' && !host.nativeSessionParam,
    isCopilot: true,
    title: copilot?.terminalReason || status,
    executionNodeId: copilot?.nativeSession?.executionNodeId ?? 'local',
  };
}

export type PinnedWorkspacesNavHost = Parameters<typeof filteredPinnedSlots>[0] &
  Parameters<typeof resolveCopilotPinnedShortcutView>[0] &
  Pick<AppShellHost, 'copilotSidebarPinIndex'>;

export type PinnedNavItem =
  | { key: typeof COPILOT_PIN_KEY; copilot: PinnedNativeSessionDisplay }
  | { key: string; pin: PinnedWorkspacePreference };

export interface PinnedWorkspacesNavView {
  /** The Co-Pilot shortcut when it is available and pinned to the sidebar. */
  copilot: PinnedNativeSessionDisplay | null;
  pins: PinnedWorkspacePreference[];
  /** Sidebar cards in the operator's saved order, Co-Pilot included. */
  items: PinnedNavItem[];
  countLabel: string;
  emptyLabel: string | null;
}

/** Visible pins in saved order, with Co-Pilot at its stored position among the workspace pins. */
function orderPinnedNavItems(
  host: Pick<PinnedWorkspacesNavHost, 'pinnedSlots' | 'copilotSidebarPinIndex'>,
  pins: PinnedWorkspacePreference[],
  copilot: PinnedNativeSessionDisplay | null,
): PinnedNavItem[] {
  const items: PinnedNavItem[] = pins.map((pin) => ({ key: pinnedWorkspaceKey(pin), pin }));
  if (!copilot) return items;
  const before = new Set(host.pinnedSlots.slice(0, host.copilotSidebarPinIndex ?? 0));
  const at = pins.filter((pin) => before.has(pin)).length;
  items.splice(at, 0, { key: COPILOT_PIN_KEY, copilot });
  return items;
}

export function resolvePinnedWorkspacesNav(
  host: PinnedWorkspacesNavHost,
  statusLoading = false,
): PinnedWorkspacesNavView {
  const available = resolveCopilotPinnedShortcutView(host, statusLoading);
  const copilot = host.copilotSidebarPinIndex === null ? null : available;
  const pins = filteredPinnedSlots(host, !!copilot);
  const extra = copilot ? 1 : 0;
  const saved = nonCopilotPinnedWorkspaces(host, !!copilot).length;
  const hidden = saved - pins.length;
  return {
    copilot,
    pins,
    items: orderPinnedNavItems(host, pins, copilot),
    countLabel: `${pins.length + extra}${hidden > 0 ? `/${saved + extra}` : ''}`,
    emptyLabel: pins.length + extra > 0 ? null : hidden > 0 ? 'hidden by filters' : 'none',
  };
}

/** Moves `fromKey` before or after `toKey` within the visible order; null when nothing moves. */
export function movePinnedNavKey(
  keys: readonly string[],
  fromKey: string,
  toKey: string,
  after: boolean,
): string[] | null {
  if (fromKey === toKey || !keys.includes(fromKey) || !keys.includes(toKey)) return null;
  const rest = keys.filter((key) => key !== fromKey);
  const next = [...rest];
  next.splice(rest.indexOf(toKey) + (after ? 1 : 0), 0, fromKey);
  return next.every((key, index) => key === keys[index]) ? null : next;
}
