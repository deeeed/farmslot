// ADR-080 A3.1: tmux panes linked to a native chat. Manual links are stored on the session's links
// record; auto links are derived from the slot sessions of runs the chat started.
import {
  applySessionTmuxLinksUpdate,
  isTerminalRunStatus,
  type NativeSessionTmuxLinksUpdateParams,
  type NativeSessionTmuxLinksUpdateResult,
  normalizeSessionTmuxLinksTarget,
  type Principal,
  type Run,
  type SessionTmuxLink,
  type SessionTmuxLinkView,
  type SlotStatus,
  type TmuxWorkerSummary,
  visibleSessionTmuxLinks,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { loadFleetStatus } from '../fleet/state.js';
import { publishNativeSessionChange } from '../resources/native-session-changes.js';
import { getAllRuns } from '../runs/store.js';
import { resolveWorkbenchPrincipalScope } from '../workbench/principal-scope.js';
import { isForeignPrincipal, type WorkbenchPrincipalScope } from '../workbench/types.js';

import { ownedSessionRecord } from './owned-session-record.js';
import { saveSessionLinks, sessionLinks } from './session-links.js';

/** tmux inventory names machines, so a link to the gateway host stores its machine id. */
function gatewayTmuxNodeId(): string {
  return readMachinePoolSnapshot().localMachines[0] ?? 'local';
}

type RunSlot = Pick<SlotStatus, 'slot' | 'machine' | 'session' | 'currentRunId'>;

/** The tmux session of the slot a run holds now. A parked run keeps its `slotId` but not the slot. */
export function runTmuxLink(
  run: Run,
  slots: ReadonlyMap<string, RunSlot>,
): SessionTmuxLink | undefined {
  const slot = run.slotId ? slots.get(run.slotId) : undefined;
  if (!slot || slot.currentRunId !== run.id || isTerminalRunStatus(run.status)) return undefined;
  return {
    executionNodeId: slot.machine,
    tmuxSession: slot.session ?? slot.slot,
    role: 'other',
    label: `Run slot ${slot.slot}`,
    source: 'auto',
    attachedAt: run.createdAt,
  };
}

/**
 * Auto links by `<node>/<session>` of the chat each run was verifiably started from. A run of a
 * principal outside `scope` adds none: its slot is redacted everywhere else too.
 */
export function autoTmuxLinksByChat(
  runs: readonly Run[],
  slots: ReadonlyMap<string, RunSlot>,
  scope: WorkbenchPrincipalScope,
): Map<string, SessionTmuxLink[]> {
  const byChat = new Map<string, SessionTmuxLink[]>();
  for (const run of runs) {
    const foreign = isForeignPrincipal(
      run.createdByPrincipalId ?? run.nativeOwnerPrincipalId,
      scope,
    );
    const link = run.origin && !foreign && runTmuxLink(run, slots);
    if (!run.origin || !link) continue;
    const key = `${run.origin.executionNodeId}/${run.origin.sessionId}`;
    const links = byChat.get(key);
    if (links) links.push(link);
    else byChat.set(key, [link]);
  }
  return byChat;
}

/** The nodes whose pane inventory is current, and whether a filter hides some of their panes. */
export interface TmuxInventory {
  workers: readonly TmuxWorkerSummary[];
  nodes: ReadonlyMap<string, { hidden: boolean }>;
}

function matches(link: SessionTmuxLink, { ref }: TmuxWorkerSummary): boolean {
  return (
    ref.nodeId === link.executionNodeId &&
    ref.session === link.tmuxSession &&
    (link.window === undefined || ref.window === link.window) &&
    (link.pane === undefined || ref.pane === link.pane || ref.paneId === link.pane)
  );
}

/** From structured pane fields only. Without a full current inventory the answer is `unknown`. */
export function withTmuxLiveness(
  links: readonly SessionTmuxLink[],
  inventory: TmuxInventory,
): SessionTmuxLinkView[] {
  return links.map((link) => {
    const node = inventory.nodes.get(link.executionNodeId);
    const panes = node ? inventory.workers.filter((worker) => matches(link, worker)) : [];
    // A node older than `pane_dead` reports no `dead` at all.
    const unsure = panes.length
      ? panes.some((pane) => pane.dead === undefined)
      : !node || node.hidden;
    const liveness = panes.some((pane) => pane.dead === false)
      ? 'live'
      : unsure
        ? 'unknown'
        : panes.length
          ? 'dead'
          : 'missing';
    return { ...link, liveness };
  });
}

export async function updateNativeSessionTmuxLinks(
  value: unknown,
  principal: Principal,
  emit: (event: string, payload: unknown) => void,
): Promise<NativeSessionTmuxLinksUpdateResult> {
  const target = normalizeSessionTmuxLinksTarget(value);
  if (!target.ok) throw new GatewayMethodError('INVALID_PARAMS', target.error);
  const ref = target.value;
  const owner = await ownedSessionRecord(ref, principal, emit);
  const { slots } = await loadFleetStatus(false, false);
  const slotById = new Map(slots.map((slot) => [slot.slot, slot]));
  const derivedAuto =
    autoTmuxLinksByChat(getAllRuns(), slotById, resolveWorkbenchPrincipalScope(principal)).get(
      `${ref.executionNodeId}/${ref.sessionId}`,
    ) ?? [];
  // Read after the last await, so a link edit made meanwhile is kept.
  const record = sessionLinks().store.get(ref)!;
  const at = new Date().toISOString();
  const applied = applySessionTmuxLinksUpdate(
    { tmuxLinks: record.tmuxLinks ?? [], dismissedAutoLinks: record.dismissedAutoLinks },
    value as NativeSessionTmuxLinksUpdateParams,
    {
      nodes: { session: ref.executionNodeId, gateway: gatewayTmuxNodeId() },
      at,
      derivedAuto,
    },
  );
  if (!applied.ok) throw new GatewayMethodError('INVALID_PARAMS', applied.error);
  saveSessionLinks({ ...record, ...applied.value, updatedAt: at });
  publishNativeSessionChange(ref.executionNodeId, owner);
  return { ...ref, tmuxLinks: visibleSessionTmuxLinks(applied.value, derivedAuto) };
}
