// slot-picker-wait.ts: the wait behind find-slot's "no suitable slot" decision, and whether
// that wait is a queue (a busy slot frees by itself) or needs an operator.
import {
  ACTIVE_RUN_STATUSES,
  isTerminalRunStatus,
  type Run,
  SLOT_PICKER_DECISION_TYPE,
  type SlotQueueWait,
  type SlotStatus,
} from '@farmslot/protocol';

import { SLOT_PHASE_RELEASING } from '../core/index.js';
import { slotGuarded } from '../core/native-worker-exclusion.js';
import { machineDiskFloorBlocker } from '../dispatch/disk-floor.js';
import { type GatewayResourceRevisions, resourceRevisions } from '../resources/revisions.js';
import { getRun, updateRun } from '../runs/store.js';

import { hasEngineDecisionWaiter, resolveEngineDecision } from './engine-decisions.js';
import { runSupersededSince } from './run-generation.js';

/** Queue entries kept on the decision; a run.list row drops payload values over 2 KB. */
const MAX_QUEUE_SLOTS = 8;

/** The slot as it reads once its current holder is gone. */
export function slotOnceFree(slot: SlotStatus): SlotStatus {
  return { ...slot, lifecycle: 'ready', phase: null, currentRunId: null, agent: 'idle' };
}

/** A run that moves without its operator; one parked on an operator wait keeps its slot. */
function isWorkingRun(runId: string): boolean {
  const run = getRun(runId);
  return run !== undefined && ACTIVE_RUN_STATUSES.includes(run.status) && !run.waitingForOperator;
}

/**
 * A slot that frees without an operator: serviced, releasing, or held by a working run. The
 * caller's dispatch validation refuses what still applies afterwards, e.g. a reserved slot.
 */
function queueEntry(slot: SlotStatus, runId: string): SlotQueueWait['slots'][number] | undefined {
  if (
    slot.missingFromPool ||
    slot.lifecycle === 'disabled' ||
    slot.lifecycle === 'manual' ||
    slot.configError ||
    slot.workspaceError ||
    slot.health.ssh === 'FAIL' ||
    // Its holder finishing frees no disk; CPU load, run caps and drains do pass by themselves.
    machineDiskFloorBlocker(slot.machine)
  )
    return undefined;
  if (slot.phase === SLOT_PHASE_RELEASING || slotGuarded(slot.slot)) return { slotId: slot.slot };
  const holder = slot.currentRunId;
  return holder && holder !== runId && isWorkingRun(holder)
    ? { slotId: slot.slot, runId: holder }
    : undefined;
}

/**
 * The busy slots a run is queued behind, or undefined when none of them both frees by itself
 * and could take the run afterwards. `usableOnceFree` is find-slot's own dispatch validation.
 */
export function findSlotQueueWait(
  slots: readonly SlotStatus[],
  runId: string,
  usableOnceFree: (slot: SlotStatus) => boolean,
): SlotQueueWait | undefined {
  const waiting = slots
    .flatMap((slot) => {
      const entry = queueEntry(slot, runId);
      return entry && usableOnceFree(slotOnceFree(slot)) ? [entry] : [];
    })
    .sort((a, b) => a.slotId.localeCompare(b.slotId));
  return waiting.length
    ? { slots: waiting.slice(0, MAX_QUEUE_SLOTS), total: waiting.length }
    : undefined;
}

/**
 * Detects a holder that started or stopped working since now, e.g. it reached its human gate.
 * A finished holder is left to its slot's own release, which still frees without an operator.
 */
export function slotHolderActivityChange(
  slots: readonly Pick<SlotStatus, 'currentRunId'>[],
): (runId: string) => boolean {
  const working = new Map(
    slots.flatMap(({ currentRunId }) =>
      currentRunId ? [[currentRunId, isWorkingRun(currentRunId)] as const] : [],
    ),
  );
  return (runId) => {
    const before = working.get(runId);
    const status = getRun(runId)?.status;
    return (
      before !== undefined &&
      status !== undefined &&
      !isTerminalRunStatus(status) &&
      isWorkingRun(runId) !== before
    );
  };
}

export function noFreeSlotsDescription(
  project: string,
  guardedSlots: readonly string[],
  queue: SlotQueueWait | undefined,
): string {
  if (queue) {
    const holders = queue.slots.map(({ slotId, runId }) =>
      runId
        ? `${slotId} (run ${runId.slice(0, 8)} is working)`
        : `${slotId} (being released, serviced or closing out earlier commands)`,
    );
    const more = queue.total - queue.slots.length;
    return `Every slot **${project}** can use is busy: ${holders.join(', ')}${more ? ` and ${more} more` : ''}. This run starts automatically when one is ready; no action is needed.`;
  }
  const one = guardedSlots.length === 1;
  const guarded = guardedSlots.length
    ? ` ${guardedSlots.join(', ')} read${one ? 's' : ''} free but ${one ? 'is' : 'are'} still preparing, being serviced or closing out earlier commands.`
    : '';
  return `No eligible free slots for **${project}**.${guarded} Selection resumes automatically when an allowed slot is ready.`;
}

/**
 * Close slot pickers an earlier process left open. A queued run keeps its slot-finding status,
 * so a gateway restart runs find-slot again; its old picker has no waiter and would stay open.
 */
export function supersedeAbandonedSlotPickers(run: Run): Run {
  const abandoned = (decision: Run['decisions'][number]) =>
    decision.type === SLOT_PICKER_DECISION_TYPE &&
    !decision.resolvedAt &&
    !hasEngineDecisionWaiter(decision.id);
  if (!run.decisions.some(abandoned)) return run;
  const resolvedAt = new Date().toISOString();
  return updateRun(run.id, {
    decisions: run.decisions.map((decision) =>
      abandoned(decision) ? { ...decision, resolvedAt, resolvedAction: 'superseded' } : decision,
    ),
  });
}

/** What find-slot's choice depends on in a free slot; a change to any of it retries selection. */
export function slotAvailabilityFacts(slot: SlotStatus, guarded = slotGuarded(slot.slot)) {
  return {
    slot: slot.slot,
    // A free slot under a prepare guard is skipped; its guard clearing is a change.
    preparing: guarded,
    machine: slot.machine,
    enabled: slot.enabled,
    dispatchable: slot.dispatchable,
    missingFromPool: slot.missingFromPool,
    resources: slot.resources,
    repo: slot.repo,
    linkedWorktree: slot.linkedWorktree,
    repoBlocker: slot.repoBlocker,
    configError: slot.configError,
    workspaceError: slot.workspaceError,
    headSha: slot.headSha,
    phase: slot.phase,
    currentRunId: slot.currentRunId,
    cleanupRunId: slot.cleanupRunId,
    handoffRunId: slot.handoffRunId,
    branch: slot.branch,
    health: slot.health,
    workspace: slot.workspace
      ? {
          headSha: slot.workspace.headSha,
          dirtyFingerprint: slot.workspace.dirtyFingerprint,
          dirtyCount: slot.workspace.dirtyCount,
          publication: slot.workspace.publication,
          remoteDefaultSha: slot.workspace.remoteDefaultSha,
          epoch: slot.workspace.epoch,
          recoveryId: slot.workspace.recoveryId,
        }
      : undefined,
  };
}

/** Keep one decision asleep until its project's observed availability actually changes. */
export async function waitForSlotPickerChange(
  runId: string,
  generation: number,
  slotIds: ReadonlySet<string>,
  initialAvailability: string,
  readAvailability: (reloadSelectionPolicy: boolean) => Promise<string>,
  decide: (onWaiting: (decisionId: string) => void) => Promise<string>,
  revisions: GatewayResourceRevisions = resourceRevisions,
  /** Whether a run holding one of the slots started or stopped working since the decision. */
  holderActivityChanged: (runId: string) => boolean = () => false,
): Promise<string> {
  if (runSupersededSince(getRun(runId), generation)) return 'abort';
  let active = true;
  let refreshing = false;
  let dirty = false;
  let configurationDirty = false;
  let ownedDecisionId: string | undefined;
  let rejectRefresh!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectRefresh = reject;
  });
  const stop = () => {
    if (ownedDecisionId) resolveEngineDecision(ownedDecisionId, 'abort');
  };
  const refresh = async () => {
    if (refreshing || !active || !ownedDecisionId) return;
    refreshing = true;
    try {
      do {
        dirty = false;
        const reloadSelectionPolicy = configurationDirty;
        configurationDirty = false;
        if (runSupersededSince(getRun(runId), generation)) {
          stop();
          return;
        }
        if (!hasEngineDecisionWaiter(ownedDecisionId)) return;
        const availability = await readAvailability(reloadSelectionPolicy);
        if (!active) return;
        if (runSupersededSince(getRun(runId), generation)) {
          stop();
          return;
        }
        if (availability !== initialAvailability) {
          resolveEngineDecision(ownedDecisionId, 'retry');
          return;
        }
      } while (dirty && active);
    } catch (error) {
      rejectRefresh(error);
    } finally {
      refreshing = false;
    }
  };
  const unsubscribe = revisions.subscribe(({ changes }) => {
    if (!active) return;
    const current = getRun(runId);
    if (changes.some(({ key }) => key.family === 'run' && key.runId === runId)) {
      // This run's own progress does not change fleet availability; only cancellation does.
      if (runSupersededSince(current, generation)) {
        stop();
        return;
      }
    }
    if (
      !changes.some(
        ({ key }) =>
          (key.family === 'slot' && slotIds.has(key.slotId)) ||
          (key.family === 'run' && holderActivityChanged(key.runId)) ||
          (key.family === 'slots' && key.project === current?.project) ||
          (key.family === 'configuration' && (!key.project || key.project === current?.project)),
      )
    )
      return;
    // Farm configuration keys include pool membership; compare observed eligibility facts
    // before retrying, so another project's templates/learnings do not rerun selection.
    configurationDirty ||= changes.some(
      ({ key }) =>
        key.family === 'configuration' && (!key.project || key.project === current?.project),
    );
    dirty = true;
    void refresh();
  });
  try {
    const result = decide((decisionId) => {
      ownedDecisionId = decisionId;
      dirty = true;
      void refresh();
    });
    return await Promise.race([result, failure]);
  } finally {
    active = false;
    unsubscribe();
    stop();
  }
}
