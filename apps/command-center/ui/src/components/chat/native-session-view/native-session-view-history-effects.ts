import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionTargetParams,
  type NativeSessionTurnDiffResult,
} from '@farmslot/protocol';
import {
  appendNativePage,
  inlineConversationEvents,
  nativeCommandLockSettled,
  type NativeConversationCache,
  type NativeConversationState,
  nativeHistoryQuery,
  type NativeTimelineEntry,
  observeNativeConversation,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { getResourceCache, getResourceNativeOwnerId } from '../../../resource-cache.js';
import { followSessionCardReceipts } from '../../../utils/native-card-receipt-sync.js';
import { safeLsRemove } from '../../../utils/storage.js';
import { readStored } from '../../shared/read-current.js';
import { isSupersededRead } from '../../shared/resource-query-controller.js';
import { observeNativeConversationResource } from '../native-session-observation.js';
import { assertNativeWorkerViewPage, nativeWorkerViewPin } from '../native-worker-target.js';

import { jumpToSequence } from './native-session-view-outline.js';
import {
  captureTimelineAnchors,
  jumpLoad,
  parentTimeline,
  restoreTimelineAnchor,
} from './native-session-view-paging.js';
import { reconcileQueuedCommands } from './native-session-view-sent-commands.js';
import type { NativeSessionViewState } from './native-session-view-state.js';
import {
  type ApprovalAcknowledgement,
  type ApprovalReplayCheck,
  sameApprovalPolicy,
} from './native-session-view-types.js';

function applyObservedApprovalState(
  host: NativeSessionViewState,
  state: NativeConversationState,
  page: NativeConversationState['data'],
): void {
  const approval = host.currentApprovalAcknowledgement;
  if (
    page &&
    approval &&
    state.subscriptionId === approval.subscriptionId &&
    page.session === approval.observed
  ) {
    host.session = approval.confirmed;
    host.historyObservation = { ...state, data: { ...page, session: approval.confirmed } };
    return;
  }
  // Keep Send fenced across stale or conflicting observations. A same-subscription
  // frame can be delayed or can skip the confirmed policy during metadata batching.
  const approvalSettled =
    !approval ||
    (page &&
      (page.session.generation !== approval.confirmed.generation ||
        (state.status === 'ready' &&
          !page.session.approvalModePending &&
          page.session.approvalMode === approval.confirmed.approvalMode)));
  if (approvalSettled) host.approvalAcknowledgement = undefined;
  host.historyObservation = state;
  host.session = page?.session;
}

function clearResolvedApprovalResponses(
  host: NativeSessionViewState,
  page: NativeSessionReadResult,
): void {
  for (const event of page.events) {
    if (event.type === 'approval.resolved' && event.request) {
      safeLsRemove(host.sessionKey(`response:${event.sessionId}:${event.request.id}`));
      host.responseAttempts = new Set(
        [...host.responseAttempts].filter((id) => id !== event.request?.id),
      );
    }
  }
}

function settleObservedLocalCommand(
  host: NativeSessionViewState,
  page: NativeSessionReadResult,
  allowQueuedOrAccepted: boolean,
): void {
  if (!host.localCommand) return;
  const receipt = page.commands.find(
    (item) =>
      item.commandId === host.localCommand?.commandId &&
      item.generation === host.localCommand?.generation,
  );
  const events = allowQueuedOrAccepted ? host.transcript.events : page.events;
  const settled =
    (allowQueuedOrAccepted && (receipt?.queued || receipt?.accepted)) ||
    nativeCommandLockSettled(host.localCommand, page.session.generation, receipt, events);
  if (settled) host.releaseLocalCommand(receipt);
}

const rowsBefore = (entries: readonly NativeTimelineEntry[], sequence: number) =>
  entries.filter((entry) => entry.key < sequence).length;

/**
 * Where the gap behind the start ended, when `next` holds more of it. Filling it leaves the first
 * event as it was, so that alone does not show that older rows arrived.
 */
function filledSeam(
  { historyGap: gap, data }: NativeConversationState,
  next: NativeConversationState,
): number | undefined {
  if (!gap || data?.session.id !== next.data?.session.id) return undefined;
  return gap.after === next.historyGap?.after ? undefined : gap.through + 1;
}

/** Older rows arrived above the reader, who keeps the row in view, the end, or the jump's target. */
function showPrependedHistory(
  host: NativeSessionViewState,
  before: number,
  inserted: () => number,
): void {
  const jump = host.jumpAfterLoad;
  // A long load shows its pages as they come, so the jump ends once its own is here.
  if (jump && !(host.historyObservation.loadingEarlier && jumpLoad(host, jump.sequence))) {
    host.jumpAfterLoad = undefined;
    // A page that was already on its way when the reader jumped can leave the rest to load.
    void host.updateComplete.then(() => jumpToSequence(host, jump.sequence));
    return;
  }
  // Only rows added at the end are news to a reader who scrolled up.
  const older = inserted();
  if (!host.virtualRows && !host.follow.following) {
    const anchors = captureTimelineAnchors(parentTimeline(host));
    void host.updateComplete.then(() => {
      if (!host.virtualRows) restoreTimelineAnchor(parentTimeline(host), anchors);
    });
  }
  host.followTimeline(before + older);
}

/** Fixtures and a run worker's conversation have no gateway receipts of their own. */
function followOwnCardReceipts(host: NativeSessionViewState, state: NativeConversationState): void {
  if (!state.data || host.fixture || host.worker) return;
  followSessionCardReceipts(state.data.session, state.subscriptionId);
}

export function observeNativeHistory(host: NativeSessionViewState): void {
  host.historyStop?.();
  host.historyStop = undefined;
  host.historyQuery = undefined;
  host.historyTarget = undefined;
  const conversations = host.fixture?.conversations;
  if (!host.selectedId || (host.fixture && !conversations)) return;
  const owner = conversations ? undefined : getResourceNativeOwnerId();
  if (!conversations && !owner) return;
  const revision = host.revision;
  const target: NativeSessionTargetParams = {
    sessionId: host.selectedId,
    executionNodeId: host.selectedNodeId,
    ...(host.worker ? { worker: nativeWorkerViewPin(host.worker) } : {}),
  };
  host.historyTarget = target;
  if (owner) host.historyQuery = nativeHistoryQuery(target, owner);
  const changed = (state: NativeConversationState) => {
    if (!host.isConnected || revision !== host.revision) return;
    const entries = host.timeline();
    const before = entries.length;
    const previousEvents = host.transcript.events;
    const prevEarliest = previousEvents[0]?.sequence;
    const page = state.data;
    const seam = filledSeam(host.historyObservation, state);
    const olderBefore = seam ? rowsBefore(entries, seam) : 0;
    applyObservedApprovalState(host, state, page);
    const mergedEvents = inlineConversationEvents(state, page?.events ?? []);
    const nextEarliest = mergedEvents[0]?.sequence;
    const prependedOlder =
      prevEarliest !== undefined &&
      nextEarliest !== undefined &&
      nextEarliest < prevEarliest &&
      previousEvents.length > 0;
    host.transcript = {
      events: mergedEvents,
      cursor: page?.cursor ?? 0,
      gapAfter: state.historyGap?.after,
    };
    host.historyScope = page?.scope;
    host.receipts = page?.commands ?? [];
    host.requests = page?.pendingRequests ?? [];
    followOwnCardReceipts(host, state);
    host.reconcileQueuedCardReceipts();
    reconcileQueuedCommands(host, host.receipts, host.transcript.events);
    host.caughtUp = state.status === 'ready' && !!page && !page.hasMore;
    host.pollError = isSupersededRead(state.error) ? '' : (state.error?.message ?? '');
    if (page && host.caughtUp) {
      clearResolvedApprovalResponses(host, page);
      settleObservedLocalCommand(host, page, false);
      if (page.historyBefore > (page.scope?.startAfter ?? 0) && !page.openingPrompt) {
        const cache = conversations ?? getResourceCache()?.conversations;
        void cache?.resolveOpeningPrompt?.(target);
      }
    }
    // A jump ends with its session or with a page that did not load.
    if (host.jumpAfterLoad?.sessionId !== target.sessionId || state.earlierError)
      host.jumpAfterLoad = undefined;
    if (prependedOlder || seam)
      showPrependedHistory(
        host,
        before,
        () => rowsBefore(host.timeline(), seam ?? prevEarliest ?? 0) - olderBefore,
      );
    else host.followTimeline(before);
    refreshConflictingApprovalHistory(host);
  };
  host.historyStop = conversations
    ? observeNativeConversation({ conversations }, target, changed)
    : observeNativeConversationResource(target, changed);
}

export function refreshConflictingApprovalHistory(host: NativeSessionViewState): void {
  const approval = host.currentApprovalAcknowledgement;
  const session = host.session;
  const subscriptionId = host.historyObservation.subscriptionId;
  if (
    !approval ||
    !session ||
    !subscriptionId ||
    !host.historyCurrent ||
    session === approval.confirmed
  ) {
    return;
  }
  const target = host.historyTarget;
  const conversations = host.fixture?.conversations ?? getResourceCache()?.conversations;
  if (!target || !conversations) return;

  // Another viewer can keep the original gateway journal open. A replacement viewer
  // that disagrees with the acknowledgement needs independent host verification.
  if (subscriptionId !== approval.subscriptionId) {
    const checked = approval.checkedReplay;
    if (
      checked?.subscriptionId === subscriptionId &&
      sameApprovalPolicy(checked.session, session)
    ) {
      if (!host.pollError && checked.error) host.pollError = checked.error;
      return;
    }
    const check: ApprovalReplayCheck = { subscriptionId, session };
    approval.checkedReplay = check;
    void reconcileApprovalHistory(host, approval, check, conversations, target);
    return;
  }
  if (approval.refreshRequested) return;
  approval.refreshRequested = true;
  // Retry notifies observers while detaching. Let the current notification finish first.
  queueMicrotask(() => {
    if (!host.isConnected || host.currentApprovalAcknowledgement !== approval) return;
    if (
      host.historyCurrent &&
      host.historyObservation.subscriptionId === subscriptionId &&
      host.session !== approval.confirmed
    ) {
      conversations.retry(target);
    } else {
      approval.refreshRequested = false;
    }
  });
}

async function reconcileApprovalHistory(
  host: NativeSessionViewState,
  approval: ApprovalAcknowledgement,
  check: ApprovalReplayCheck,
  conversations: NativeConversationCache,
  target: NativeSessionTargetParams,
): Promise<void> {
  const { subscriptionId, session: replay } = check;
  const replayIsCurrent = () =>
    host.isConnected &&
    host.currentApprovalAcknowledgement === approval &&
    approval.checkedReplay === check &&
    host.historyCurrent &&
    host.historyObservation.subscriptionId === subscriptionId &&
    host.session?.generation === replay.generation &&
    host.session.ownerPrincipalId === replay.ownerPrincipalId &&
    sameApprovalPolicy(host.session, replay);
  try {
    const hostSession: NativeSessionInfo = await conversations.readSessionFromHost(target);
    // A verified pending change still fences Send and can now be retried explicitly.
    if (replayIsCurrent() && sameApprovalPolicy(hostSession, replay)) {
      host.approvalAcknowledgement = undefined;
      host.requestUpdate();
    }
  } catch (error) {
    // The stream can still settle the acknowledgement. The history Retry button
    // can also attach a new viewer and check the returned policy again.
    if (replayIsCurrent()) {
      check.error = error instanceof Error ? error.message : String(error);
      host.pollError = check.error;
    }
  }
}

export function schedulePoll(host: NativeSessionViewState, delay = 0): void {
  if (!host.fixture || host.fixture.conversations) {
    host.observeHistory();
    return;
  }
  clearTimeout(host.timer);
  if (host.isConnected && host.connected) host.timer = setTimeout(() => void host.poll(), delay);
}

function validateFixtureWorkerPage(
  host: NativeSessionViewState,
  page: NativeSessionReadResult,
): void {
  if (page.session.id !== host.selectedId || page.session.executionNodeId !== host.selectedNodeId) {
    throw new Error('Native replay returned another session or execution node');
  }
  if (!host.worker) return;
  assertNativeWorkerViewPage(host.worker, page);
  const scope = page.scope!;
  if (
    host.historyScope &&
    (scope.startAfter !== host.historyScope.startAfter ||
      scope.endAt < host.historyScope.endAt ||
      (host.historyScope.released && (!scope.released || scope.endAt !== host.historyScope.endAt)))
  ) {
    throw new Error('Task history boundaries changed');
  }
  if (!host.historyScope) host.transcript = { events: [], cursor: scope.startAfter };
  host.historyScope = scope;
}

export async function pollFixtureHistory(host: NativeSessionViewState): Promise<void> {
  const fixture = host.fixture;
  if (!fixture) return;
  if (host.polling || !host.selectedId || !host.connected) {
    host.schedule();
    return;
  }
  const revision = host.revision;
  host.polling = true;
  try {
    for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
      const page = await fixture.read({
        sessionId: host.selectedId,
        executionNodeId: host.selectedNodeId,
        ...(host.worker ? { worker: nativeWorkerViewPin(host.worker) } : {}),
        ...(host.worker && !host.historyScope ? {} : { after: host.transcript.cursor }),
        limit: 200,
      });
      if (!host.isConnected || revision !== host.revision) return;
      validateFixtureWorkerPage(host, page);
      host.pollError = '';
      const before = host.timeline().length;
      host.transcript = appendNativePage(host.transcript, page);
      clearResolvedApprovalResponses(host, page);
      host.session = page.session;
      host.receipts = page.commands;
      host.requests = page.pendingRequests;
      host.reconcileQueuedCardReceipts();
      reconcileQueuedCommands(host, host.receipts, host.transcript.events);
      host.caughtUp = !page.hasMore;
      settleObservedLocalCommand(host, page, true);
      host.followTimeline(before);
      await host.updateComplete;
      if (!page.hasMore) break;
    }
  } catch (error) {
    if (revision === host.revision) {
      host.pollError = (error as Error).message;
      host.caughtUp = false;
    }
  } finally {
    host.polling = false;
    // Fixture previews drain on explicit events only; production observes the shared cache.
  }
}

export function toggleTurnDiff(host: NativeSessionViewState, sequence: number, path: string): void {
  const key = `${sequence}:${path}`;
  const open = new Set(host.openTurnFiles);
  if (open.delete(key)) {
    host.openTurnFiles = open;
    return;
  }
  host.openTurnFiles = open.add(key);
  const session = host.session;
  // A fetched or pending diff is kept; a failed fetch is tried again when the file is reopened.
  const known = host.turnDiffs.get(key);
  if (!session || (known && !known.error)) return;
  const revision = host.revision;
  const settle = (value: { diff?: string; error?: string }) => {
    if (revision === host.revision) host.turnDiffs = new Map(host.turnDiffs).set(key, value);
  };
  host.turnDiffs = new Map(host.turnDiffs).set(key, {});
  const applyStored = (result: NativeSessionTurnDiffResult) => settle({ diff: result.diff });
  readStored<NativeSessionTurnDiffResult>(
    resourceQuery<NativeSessionTurnDiffResult>(Methods.NATIVE_SESSION_TURN_DIFF, {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      sequence,
      path,
      ...(host.worker ? { worker: host.workerControl } : {}),
    }),
    applyStored,
  ).then(applyStored, (error: unknown) => settle({ error: (error as Error).message }));
}
