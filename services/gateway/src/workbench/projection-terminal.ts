// ADR-080 Part A: One workbench row per tmux session, projected from all of its panes.
import {
  isTmuxShellCommand,
  meaningfulTmuxPaneTitle,
  type TmuxWorkerSummary,
  type WorkbenchExecutionState,
  type WorkbenchRecord,
  type WorkbenchRowKey,
} from '@farmslot/protocol';

import { clampWorkbenchText, EMPTY_WORKBENCH_LINKS } from './projection-runs.js';
import type { WorkbenchProjectedItem } from './types.js';

type SessionPanes = readonly [TmuxWorkerSummary, ...TmuxWorkerSummary[]];

/** Panes by tmux session. A pane with a linked run is left out: the run's own row stands for it. */
export function groupTerminalPanes(workers: readonly TmuxWorkerSummary[]): SessionPanes[] {
  const sessions = new Map<WorkbenchRowKey, [TmuxWorkerSummary, ...TmuxWorkerSummary[]]>();
  for (const worker of workers) {
    if (worker.linkedRunId) continue;
    const key: WorkbenchRowKey = `terminal:${worker.ref.nodeId}/${worker.ref.session}`;
    const panes = sessions.get(key);
    if (panes) panes.push(worker);
    else sessions.set(key, [worker]);
  }
  return [...sessions.values()];
}

function changedAt(pane: TmuxWorkerSummary): number {
  return pane.lastChangedAt ?? pane.status.observedAt ?? 0;
}

/** Most telling first. `active` is only tmux focus, so it decides late and never means liveness. */
function paneRank(pane: TmuxWorkerSummary): number[] {
  const { requiresAttention, source, state } = pane.status;
  return [
    Number(!pane.dead),
    Number(Boolean(requiresAttention)),
    Number(state === 'active' || state === 'waiting'),
    Number(source !== 'tmux' || !isTmuxShellCommand(pane.command)),
    Number(pane.active === true),
    changedAt(pane),
  ];
}

function primaryPane([first, ...rest]: SessionPanes): TmuxWorkerSummary {
  return rest.reduce((best, pane) => {
    const bestRank = paneRank(best);
    const difference = paneRank(pane)
      .map((value, index) => value - bestRank[index]!)
      .find((value) => value !== 0);
    // Equal panes: the lower target, so the choice does not follow inventory order.
    const wins = difference ? difference > 0 : pane.ref.target < best.ref.target;
    return wins ? pane : best;
  }, first);
}

function sessionState(panes: SessionPanes): WorkbenchExecutionState {
  const live = panes.filter((pane) => !pane.dead);
  if (live.length === 0) return 'closed';
  if (live.some(({ status }) => status.state === 'active')) return 'active';
  if (live.some(({ status }) => status.state === 'idle' || status.state === 'waiting'))
    return 'idle';
  return 'unknown';
}

/** Needs positive evidence: a shell in the foreground, read as idle, with no run or runner. */
function isIdleTerminalPane(pane: TmuxWorkerSummary): boolean {
  return (
    !pane.dead &&
    isTmuxShellCommand(pane.command) &&
    pane.status.source === 'tmux' &&
    !pane.status.requiresAttention &&
    pane.status.state === 'idle' &&
    !pane.linkedRunId &&
    !pane.linkedRunner &&
    !pane.processRunnerIds?.length
  );
}

function sessionSearchText(panes: SessionPanes): string[] {
  const { nodeId, session } = panes[0].ref;
  const words = panes.flatMap((pane) => [
    pane.title,
    pane.command,
    pane.cwd,
    pane.ref.windowName,
    pane.linkedSlotId,
    pane.branch,
  ]);
  return [...new Set([session, nodeId, ...words.filter((word) => word !== undefined)])];
}

export function buildTerminalItem(panes: SessionPanes, revision: string): WorkbenchProjectedItem {
  const primary = primaryPane(panes);
  const { nodeId, pane, session, target, window } = primary.ref;
  const state = sessionState(panes);
  const paneTitle = meaningfulTmuxPaneTitle(primary.title, { cwd: primary.cwd, nodeId, session });
  const slotId = primary.linkedSlotId ?? panes.find((entry) => entry.linkedSlotId)?.linkedSlotId;
  const branch = primary.branch ?? panes.find((entry) => entry.branch)?.branch;
  const updatedAt = Math.max(...panes.map(changedAt)) || Date.now();
  const record: WorkbenchRecord = {
    key: `terminal:${nodeId}/${session}`,
    ref: { entity: 'terminal', executionNodeId: nodeId, tmuxSession: session },
    archetype: 'terminal',
    title: clampWorkbenchText(paneTitle ? `${session} · ${paneTitle}` : session),
    roles: {},
    current: {
      transport: 'tmux',
      executionNodeId: nodeId,
      tmuxSession: session,
      tmuxTarget: target,
      ...(window ? { tmuxWindow: window } : {}),
      ...(pane ? { tmuxPane: pane } : {}),
      state,
    },
    executionCount: panes.length,
    links: { ...EMPTY_WORKBENCH_LINKS, prs: [] },
    tmuxLinkCount: 0,
    ...(slotId || branch
      ? {
          workspace: {
            ...(slotId ? { slotId } : {}),
            ...(branch ? { branch: clampWorkbenchText(branch, 96) } : {}),
          },
        }
      : {}),
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: new Date(updatedAt).toISOString(),
    revision,
  };
  return {
    tmuxLinks: [],
    record,
    idleShell: panes.every(isIdleTerminalPane),
    searchMeta: {
      branch,
      prs: [],
      tickets: [],
      runIds: [],
      dropIds: [],
      stateBucket: state === 'closed' ? 'closed' : 'active',
      claimIds: [],
      leaseRoles: [],
      extraText: sessionSearchText(panes),
    },
  };
}
