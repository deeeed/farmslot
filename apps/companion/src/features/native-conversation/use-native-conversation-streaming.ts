import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
  Methods,
  type NativeCommandReceipt,
  nativeMultimodalCapabilities,
  type NativeSessionEvent,
  type NativeSessionListResult,
  type NativeSessionTargetParams,
  type RunGetResult,
  type TaskProgressResult,
} from '@farmslot/protocol';
import {
  inlineConversationEvents,
  nativeHistoryParams,
  nativeObservationQuery,
  nativeTimelineRows,
  type NativeTranscript,
  nativeWork,
  type ResourceQuery,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { useNativeConversation } from '../../hooks/useNativeConversation';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { currentFarmConnection } from '../../lib/connection-authority';
import {
  buildCompanionNativeRunProgress,
  companionRunProgressTarget,
  selectMatchingCompanionTaskProgress,
} from '../../lib/native-run-progress';
import { projectNativeTimeline } from '../../lib/native-streaming-ui';
import {
  nativeWorkerForAction,
  nativeWorkerViewControl,
  nativeWorkerViewForRun,
  type NativeWorkerViewTarget,
} from '../../lib/native-worker-target';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { savedForDisplay, visibleReadError } from '../../lib/resource-read-status';
import { canOpenNativeConversation, type WorkspaceAccess } from '../../lib/workspace-access';
import { useConnectionStore } from '../../store/connection';

import {
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  errorMessage,
  type NativeConversationParams,
  type NativeTimelineMemo,
  NO_COMMANDS,
  NO_EVENTS,
} from './native-conversation-controller.types';
import {
  buildHistoryQuery,
  buildWorkerSelection,
  buildWorkspaceTargets,
} from './native-conversation-controller-helpers';

function useLinkedRunProgress(
  linkedRunId: string | undefined,
  access: WorkspaceAccess,
  heldConnected: boolean,
) {
  const runQuery = useMemo(
    () =>
      linkedRunId && access === 'farm'
        ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: linkedRunId })
        : undefined,
    [linkedRunId, access],
  );
  const runObservation = useResourceQuery(runQuery);
  const linkedRun = runQuery ? runObservation.data?.run : undefined;
  const progressTarget = useMemo(() => companionRunProgressTarget(linkedRun), [linkedRun]);
  const progressKey = progressTarget?.key;
  const progressRunId = progressTarget?.params.runId;
  const progressSlotId = progressTarget?.params.slotId;
  const progressQuery = useMemo(
    () =>
      progressRunId && access === 'farm'
        ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, {
            slotId: progressSlotId ?? '',
            runId: progressRunId,
          })
        : undefined,
    [progressRunId, progressSlotId, access],
  );
  const progressObservation = useResourceQuery(progressQuery);
  const progressAttemptRef = useRef<{
    key?: string;
    lastData?: TaskProgressResult;
    retiredData?: TaskProgressResult;
  }>({});
  if (progressAttemptRef.current.key !== progressKey) {
    progressAttemptRef.current = {
      key: progressKey,
      retiredData: progressAttemptRef.current.key ? progressAttemptRef.current.lastData : undefined,
      lastData: undefined,
    };
  }
  const rawProgressData =
    progressObservation.data && progressObservation.data === progressAttemptRef.current.retiredData
      ? undefined
      : progressObservation.data;
  if (rawProgressData) {
    progressAttemptRef.current.retiredData = undefined;
    progressAttemptRef.current.lastData = rawProgressData;
  }
  const matchedProgress = useMemo(
    () => selectMatchingCompanionTaskProgress(linkedRun, rawProgressData),
    [linkedRun, rawProgressData],
  );
  const runProgressStale = progressQuery
    ? savedForDisplay(progressObservation, heldConnected)
    : false;
  const runProgressError = progressQuery
    ? visibleReadError(progressObservation, runProgressStale)?.message
    : undefined;
  const runProgress = useMemo(
    () => (linkedRun ? buildCompanionNativeRunProgress(linkedRun, matchedProgress) : null),
    [linkedRun, matchedProgress],
  );
  return {
    runQuery,
    runObservation,
    progressQuery,
    runProgress,
    runProgressStale,
    runProgressError,
  };
}

function useTimelineProjection(
  events: NativeSessionEvent[],
  historyIdentity: string,
  gapAfter: number | undefined,
) {
  const timelineMemo = useRef<NativeTimelineMemo & { work?: ReturnType<typeof nativeWork> }>({});
  // Built once per transcript change, never while typing. Unchanged entries and rows stay the same
  // objects, so a streamed delta re-renders only the row it extends.
  return useMemo(() => {
    const previous = timelineMemo.current.session === historyIdentity ? timelineMemo.current : {};
    const entries = projectNativeTimeline(events, previous.entries, gapAfter);
    const rows = nativeTimelineRows(entries, previous.rows);
    const nextWork = nativeWork(events);
    const prevWork = previous.work;
    const work =
      prevWork && nextWork && prevWork.since === nextWork.since && prevWork.tool === nextWork.tool
        ? prevWork
        : nextWork;
    timelineMemo.current = { session: historyIdentity, entries, rows, work };
    return { entries, rows, work };
  }, [events, historyIdentity, gapAfter]);
}

function useWorkerTargetBinding(
  params: NativeConversationParams,
  node: string,
  conn: ConversationConnectionContext,
  runQuery: ReturnType<typeof useLinkedRunProgress>['runQuery'],
  runObservation: ReturnType<typeof useLinkedRunProgress>['runObservation'],
) {
  const { runId, contextId, sessionId, leaseId, generation } = params;
  const selection = useMemo(
    () => buildWorkerSelection({ runId, contextId, sessionId, leaseId, generation }, node),
    [runId, contextId, sessionId, leaseId, generation, node],
  );
  const worker = useMemo(
    () =>
      runObservation.data && runQuery
        ? nativeWorkerViewForRun(runObservation.data.run, selection)
        : undefined,
    [runObservation.data, runQuery, selection],
  );
  const currentWorker = useCallback(
    (): NativeWorkerViewTarget | undefined =>
      runQuery &&
      nativeWorkerForAction(
        getResourceCache()?.read(runQuery),
        selection,
        useConnectionStore.getState().status === 'connected',
      ),
    [runQuery, selection],
  );
  const farmConnection = useMemo(
    () =>
      params.runId && conn.client
        ? currentFarmConnection(conn.client, useConnectionStore.getState)
        : undefined,
    [
      conn.client,
      conn.generation,
      conn.connection,
      conn.profile,
      conn.principalId,
      conn.authorityEpoch,
      params.runId,
    ],
  );
  return { selection, worker, currentWorker, farmConnection };
}

function createStreamingReadActions(input: {
  historyTarget: NativeSessionTargetParams | undefined;
  inventoryQuery: ResourceQuery<NativeSessionListResult> | undefined;
  runQuery: ResourceQuery<RunGetResult> | undefined;
  progressQuery: ResourceQuery<TaskProgressResult> | undefined;
  storageKey: string;
  refs: ConversationSharedRefs;
  setError: (value: string) => void;
}) {
  const { historyTarget, inventoryQuery, runQuery, progressQuery, storageKey, refs } = input;
  const setScopedError = (cause: unknown) => {
    if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
      input.setError(errorMessage(cause));
    }
  };
  refs.refreshRef.current = async () => {
    if (historyTarget) {
      getResourceCache()?.conversations?.retry(historyTarget);
      return;
    }
    try {
      if (inventoryQuery && getResourceCache()?.read<unknown>(inventoryQuery).error) {
        await getResourceCache()?.retry<unknown>(inventoryQuery);
      }
    } catch (cause) {
      setScopedError(cause);
    }
  };
  const loadHistory = async (
    part: 'loadEarlier' | 'loadStartWindow' | 'loadFromStart' | 'loadOmitted' | 'cancelEarlierLoad',
  ) => {
    if (!historyTarget) return;
    try {
      await getResourceCache()?.conversations?.[part]?.(historyTarget);
    } catch (cause) {
      setScopedError(cause);
    }
  };
  const retryRun = async () => {
    if (!runQuery && !progressQuery) return;
    const cache = getResourceCache();
    try {
      if (runQuery && cache?.read(runQuery).error) await cache.retry(runQuery);
      if (progressQuery && cache?.read(progressQuery).error) await cache.retry(progressQuery);
      if (refs.alive.current) await refs.refreshRef.current();
    } catch (cause) {
      setScopedError(cause);
    }
  };
  return { loadHistory, retryRun };
}

function deriveObservationSummary(input: {
  allowed: boolean;
  sessionId: string | undefined;
  historyObservation: ReturnType<typeof useNativeConversation>;
  events: NativeSessionEvent[];
  inventoryObservation: ReturnType<typeof useResourceQuery<NativeSessionListResult>>;
}) {
  const { allowed, sessionId, historyObservation, inventoryObservation } = input;
  const snapshot = allowed ? historyObservation.data : undefined;
  const transcript: NativeTranscript = {
    events: snapshot ? input.events : NO_EVENTS,
    cursor: snapshot?.cursor ?? 0,
  };
  const session = snapshot?.session;
  const sessions = allowed
    ? (inventoryObservation.data?.sessions ?? [])
        .filter((item) => !item.workerManaged)
        .slice()
        .reverse()
    : [];
  const unavailable = (inventoryObservation.data?.unavailableExecutionNodes ?? []).map(
    (item) => `${item.executionNodeId}: ${item.message}`,
  );
  const caughtUp = historyObservation.status === 'ready' && !!snapshot && !snapshot.hasMore;
  const pollError = !allowed
    ? 'This account cannot open a farm worker conversation.'
    : ((sessionId ? historyObservation : inventoryObservation).error?.message ?? '');
  return { snapshot, transcript, session, sessions, unavailable, caughtUp, pollError };
}

export interface UseNativeConversationStreamingInput {
  params: NativeConversationParams;
  conn: ConversationConnectionContext;
  focused: boolean;
  node: string;
  storageKey: string;
  refs: ConversationSharedRefs;
  setError: (value: string) => void;
}

/** A long session's first prompt sits before its loaded history, so it is read by itself. */
function useOpeningPromptFallback(
  historyTarget: ReturnType<typeof nativeHistoryParams> | undefined,
  status: ReturnType<typeof useNativeConversation>['status'],
  snapshot: ReturnType<typeof deriveObservationSummary>['snapshot'],
): void {
  const needsOpeningPromptFallback =
    status === 'ready' &&
    Boolean(historyTarget) &&
    Boolean(snapshot) &&
    (snapshot?.historyBefore ?? 0) > (snapshot?.scope?.startAfter ?? 0) &&
    !snapshot?.openingPrompt;
  const snapshotGeneration = snapshot?.session.generation;
  const snapshotHostGeneration = snapshot?.streamCursor?.hostGeneration;
  useEffect(() => {
    if (!needsOpeningPromptFallback || !historyTarget) return;
    void getResourceCache()?.conversations?.resolveOpeningPrompt?.(historyTarget);
  }, [needsOpeningPromptFallback, historyTarget, snapshotGeneration, snapshotHostGeneration]);
}

export function useNativeConversationStreaming(input: UseNativeConversationStreamingInput) {
  const { params, conn, focused, node, storageKey, refs, setError } = input;
  const runState = useLinkedRunProgress(
    params.runId?.trim() || undefined,
    conn.access,
    conn.heldConnected,
  );
  const workerState = useWorkerTargetBinding(
    params,
    node,
    conn,
    runState.runQuery,
    runState.runObservation,
  );
  const historyOwner = getResourceNativeOwnerId();
  const historyQuery = useMemo(
    () => buildHistoryQuery(params.sessionId, params.runId, node, workerState.worker, historyOwner),
    [params.sessionId, params.runId, node, workerState.worker, historyOwner],
  );
  const inventoryQuery = useMemo(
    () =>
      !params.sessionId && historyOwner
        ? nativeObservationQuery<NativeSessionListResult>(
            Methods.NATIVE_SESSION_LIST,
            {},
            historyOwner,
          )
        : undefined,
    [params.sessionId, historyOwner],
  );
  const historyTarget = useMemo(
    () => (historyQuery ? nativeHistoryParams(historyQuery.params) : undefined),
    [historyQuery],
  );
  const historyObservation = useNativeConversation(historyTarget, focused);
  const inventoryObservation = useResourceQuery(inventoryQuery);
  const allowed = canOpenNativeConversation(
    conn.access,
    params.runId || params.contextId || params.leaseId || params.generation,
  );
  const { data, prependedEvents, omittedEvents } = historyObservation;
  const events = useMemo(
    () => inlineConversationEvents({ prependedEvents, omittedEvents }, data?.events ?? NO_EVENTS),
    [prependedEvents, omittedEvents, data?.events],
  );
  const summary = deriveObservationSummary({
    events,
    allowed,
    sessionId: params.sessionId,
    historyObservation,
    inventoryObservation,
  });
  const { snapshot, transcript, session } = summary;
  useOpeningPromptFallback(historyTarget, historyObservation.status, snapshot);
  const readActions = createStreamingReadActions({
    historyTarget,
    inventoryQuery,
    runQuery: runState.runQuery,
    progressQuery: runState.progressQuery,
    storageKey,
    refs,
    setError,
  });
  const latestCommandsRef = useRef<readonly NativeCommandReceipt[]>(NO_COMMANDS);
  latestCommandsRef.current = snapshot?.commands ?? NO_COMMANDS;
  const latestEventsRef = useRef<readonly NativeSessionEvent[]>(NO_EVENTS);
  latestEventsRef.current = transcript.events;
  const historyTargetRef = useRef(historyTarget);
  historyTargetRef.current = historyTarget;
  const multimodal = useMemo(
    () =>
      nativeMultimodalCapabilities(
        session?.runner,
        session?.observedModel ?? session?.model,
        session?.capabilities,
      ),
    [session?.runner, session?.observedModel, session?.model, session?.capabilities],
  );
  const workerControl = workerState.worker && nativeWorkerViewControl(workerState.worker, session);
  const target: NativeSessionTargetParams = {
    sessionId: params.sessionId ?? '',
    executionNodeId: node,
    ...(workerControl ? { worker: workerControl } : {}),
  };
  const cwd = session?.cwd;
  /** File links and turn diffs read the session's folder with the history's worker pin. */
  const { workspace, turnDiffs } = useMemo(
    () => buildWorkspaceTargets(params.sessionId, node, cwd, workerState.worker, conn.access),
    [params.sessionId, node, cwd, workerState.worker, conn.access],
  );
  const timeline = useTimelineProjection(
    transcript.events,
    `${node}:${params.sessionId ?? ''}`,
    historyObservation.historyGap?.after,
  );

  return {
    ...runState,
    ...workerState,
    ...timeline,
    ...readActions,
    ...summary,
    historyQuery,
    historyTarget,
    historyTargetRef,
    historyObservation,
    inventoryObservation,
    allowed,
    multimodal,
    workerControl,
    target,
    workspace,
    turnDiffs,
    latestCommandsRef,
    latestEventsRef,
  };
}
