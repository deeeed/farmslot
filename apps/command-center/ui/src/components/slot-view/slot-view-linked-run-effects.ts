import type { Run } from '@farmslot/protocol';

import { isRecoveryEpochCurrent } from '../../utils/reconnect.js';

import type { SlotView } from './slot-view.js';
import {
  isSlotViewContextPinUnresolved,
  shouldPreserveSlotViewCachedNullRun,
  type SlotViewLinkedRunSource,
  slotViewLinkedRunTransition,
} from './slot-view-linked-run-model.js';
import { slotViewPendingReviewSnapshot } from './slot-view-model.js';
import { chooseSlotViewContext } from './slot-view-panel-state.js';
import { rekeySlotViewBranchTabs } from './slot-view-tab-content.js';
import { getSlotViewHashParam, requestedRunFromHash } from './slot-view-url-state.js';

function reviewProgressDetail(run: Run | null | undefined): string | null {
  return run?.steps.find((step) => step.name === 'review')?.detail ?? null;
}

function taskContextSignature(run: Run | null | undefined): string {
  return (run?.agentContexts ?? [])
    .map(
      (context) =>
        `${context.id}:${context.role}:${context.taskFile ?? ''}:${context.status ?? ''}`,
    )
    .sort()
    .join('|');
}

export function applySlotViewLinkedRun(
  view: SlotView,
  run: Run | null,
  prevRunStatus: string | null,
  source: SlotViewLinkedRunSource = 'rpc',
): string | null {
  const requestedRunId = requestedSlotViewRunFromUrl();
  const requestedContextId = getSlotViewHashParam('contextId');
  const retainedRun =
    requestedRunId && requestedContextId && view._linkedRun?.id !== requestedRunId
      ? null
      : view._linkedRun;
  const contextPinUnresolved = isSlotViewContextPinUnresolved({
    run: run ?? (source === 'cache' ? retainedRun : null),
    requestedRunId,
    requestedContextId,
    slotId: view.slotId,
  });
  if (contextPinUnresolved) run = null;
  const previousRunId = view._lastLinkedRunId;
  const previousActiveTaskFile = view._lastLinkedRunActiveTaskFile;
  const previousReviewProgress = view._lastLinkedRunReviewProgress;
  const previousTaskContextSignature = taskContextSignature(view._linkedRun);
  const previousSnapshot = slotViewPendingReviewSnapshot(view._linkedRun);
  if (!run) {
    // Only the RPC source confirms a run is actually gone. A cached null can
    // be a transient hydration miss during mount or reconnect — overwriting
    // _linkedRun and dropping _lastLinkedRunId here would erase the prior run
    // identity, so the next RPC arrival could not detect run transitions.
    if (shouldPreserveSlotViewCachedNullRun({ source, previousRunId, contextPinUnresolved })) {
      return prevRunStatus;
    }
    view._linkedRun = null;
    if (source === 'rpc' && previousRunId !== null && isRecoveryEpochCurrent(view._recoveryEpoch)) {
      clearSelectedSlotViewAgentContextForSlot(view);
    }
    view._lastLinkedRunId = null;
    view._lastLinkedRunActiveTaskFile = null;
    view._lastLinkedRunReviewProgress = null;
    return null;
  }

  const nextSnapshot = slotViewPendingReviewSnapshot(run);
  const nextSnapshotBase = nextSnapshot?.baseSha || '';
  const nextSnapshotHead = nextSnapshot?.headSha || '';
  const previousSnapshotKey = previousSnapshot
    ? `${previousSnapshot.baseSha}:${previousSnapshot.headSha}`
    : '';
  const nextSnapshotKey =
    nextSnapshotBase && nextSnapshotHead ? `${nextSnapshotBase}:${nextSnapshotHead}` : '';

  view._linkedRun = run;
  view._lastLinkedRunId = run.id;
  view._lastLinkedRunActiveTaskFile = run.activeTaskFile ?? null;
  view._lastLinkedRunReviewProgress = reviewProgressDetail(run);
  if (previousSnapshotKey !== nextSnapshotKey) {
    view._branchDiffGeneration += 1;
    view._liveDiffContents = new Map();
    view._branchDiffFiles = [];
    view._branchDiffTestPatterns = null;
    view._branchDiffBase = nextSnapshotBase || 'main';
    view._branchDiffHead = nextSnapshotHead;
    view._branchDiffTotalAdd = 0;
    view._branchDiffTotalDel = 0;
    view._branchDiffError = null;
    rekeySlotViewBranchTabs(view, nextSnapshot);
    if (view._isLive) void view._loadBranchDiff();
  }
  const transition = slotViewLinkedRunTransition({
    previousRunId,
    nextRunId: run.id,
    prevRunStatus,
    nextRunStatus: run.status,
  });
  // Agent-context selections are run-scoped. Clear the persisted per-slot tab
  // when the run changes or completes so the next dispatch starts on its
  // primary worker instead of a stale review/ci-fix tab. Only clear when
  // the live recovery epoch is current; cached/RPC disagreement during
  // reconnect must not wipe pinned tabs.
  if (transition.shouldClearAgentContext && isRecoveryEpochCurrent(view._recoveryEpoch)) {
    clearSelectedSlotViewAgentContextForSlot(view);
  }
  if (transition.shouldResetUnavailableContexts && view._unavailableContextKeys.size > 0) {
    view._unavailableContextKeys = new Set();
  }

  if (
    (run.activeTaskFile ?? null) !== previousActiveTaskFile ||
    reviewProgressDetail(run) !== previousReviewProgress ||
    taskContextSignature(run) !== previousTaskContextSignature
  ) {
    view._structuredProgress = undefined;
    view._taskSteps = [];
    void view._parseTaskSteps();
    void view._fetchStructuredProgress();
  }

  view._autoPinTaskFolder();
  if (transition.shouldRefreshMonitoringProgress) {
    if (view._pinnedFolder) view._loadPinnedEntries();
    view._fetchStructuredProgress();
  }
  return run.status;
}

/**
 * Clear the per-slot persisted contextId pin and fall back to primary.
 * Called on detected runChanged / reachedTerminal within the same session.
 *
 * Cross-page-load limitation: on a fresh mount, `_lastLinkedRunId` is null,
 * so the first RPC run cannot detect runChanged. Persisted pins are therefore
 * treated as role-following-the-slot and degrade through normal selection.
 */
export function clearSelectedSlotViewAgentContextForSlot(view: SlotView): void {
  chooseSlotViewContext(view, 'primary');
}

/** Forgets the run on screen, for another slot, run address or owner. */
export function resetSlotViewLinkedRun(view: SlotView): void {
  view._linkedRun = null;
  // The run's identity too: the next slot's first run would otherwise count as a changed run and
  // clear the agent context saved for that slot.
  view._lastLinkedRunId = null;
  view._lastLinkedRunActiveTaskFile = null;
  view._lastLinkedRunReviewProgress = null;
  retireSlotViewRunCommands(view);
}

/** Another run is on screen: what the operator started on the former one no longer shows. */
export function retireSlotViewRunCommands(view: SlotView): void {
  view._tmuxRestoreRequest = undefined;
  view._tmuxRestoreRunning = false;
  view._tmuxRestoreFeedback = '';
  view._tmuxRestoreError = '';
  view._runCommandError = '';
}

export function requestedSlotViewRunFromUrl(): string | null {
  return requestedRunFromHash();
}
