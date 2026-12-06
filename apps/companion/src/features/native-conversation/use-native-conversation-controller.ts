import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type InteractiveCardReceipt,
  Methods,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  nativeMultimodalCapabilities,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionResponse,
  type NativeSessionSendParams,
  type NativeSessionSendResult,
  type NativeSessionTargetParams,
  reconcileQueuedCardReceipt,
  type RunGetResult,
  type TaskProgressResult,
} from '@farmslot/protocol';
import {
  nativeCommandLockSettled,
  nativeConversationOmissionNotice,
  nativeHistoryCanAct,
  nativeHistoryCanSend,
  nativeHistoryParams,
  nativeHistoryQuery,
  nativeImplementableKey,
  nativeImplementPrompt,
  nativeMessageCancelable,
  nativeMessageDropped,
  nativeMessageShown,
  nativeObservationQuery,
  nativeSendLabel,
  nativeSessionSupportsSteer,
  nativeSteerAvailable,
  type NativeTimelineEntry,
  type NativeTimelineRow,
  nativeTimelineRows,
  type NativeTranscript,
  nativeWork,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import {
  type NativeFollowProof,
  observeNativeConversation as observeNativeConversationProof,
} from '../../farmslot/run-collections-proof';
import { useNativeConversation } from '../../hooks/useNativeConversation';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { currentFarmConnection } from '../../lib/connection-authority';
import { takeCompanionCopilotDraftEntry } from '../../lib/copilot-ops-dock';
import {
  type CompanionDraftAttachment,
  createCompanionDraftAttachment,
  pruneSentAttachmentPreviews,
  uploadCompanionAttachment,
} from '../../lib/native-attachments';
import { nativeQueuedSteerAvailable } from '../../lib/native-composer';
import {
  type ConversationDraftRequest,
  mergeIncomingConversationDraft,
  nativeConversationWritable,
  nativeRetryAvailable,
  planIncomingDraftRequest,
  resolveRestoredConversationControls,
  type SavedConversationControls,
} from '../../lib/native-conversation';
import {
  createInteractiveCardReceiptStore,
  createNativeConversationStorage,
  nativeConversationStorageKey,
} from '../../lib/native-conversation-storage';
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
  type NativeWorkerViewSelection,
  type NativeWorkerViewTarget,
  sameNativeWorkerViewBinding,
} from '../../lib/native-worker-target';
import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { savedForDisplay, visibleReadError } from '../../lib/resource-read-status';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import {
  isManagedSharedCacheUri,
  peekCopilotShares,
  removeCopilotShareById,
  stageSharedEntriesForComposer,
  subscribeCopilotShareQueue,
} from '../../lib/share-intake';
import {
  deleteLocalTempFile,
  getLocalFileSize,
  readLocalFileBase64,
} from '../../lib/share-intake-fs';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { canOpenNativeConversation, workspaceAllowsMethod } from '../../lib/workspace-access';
import { useConnectionStore } from '../../store/connection';
import { useHeldConnection } from '../../store/held-connection';

import type { NativeAttachmentPayloadInput } from './components/NativeAttachmentBar';
import { nativeConversationError } from './native-conversation-error';
import { useNativeSessionResume } from './use-native-session-resume';
import { useNativeSessionSetup } from './use-native-session-setup';

export interface NativeConversationParams {
  sessionId?: string;
  executionNodeId?: string;
  runId?: string;
  contextId?: string;
  leaseId?: string;
  generation?: string;
  draft?: string;
  draftRequest?: ConversationDraftRequest;
  consumeSharedIntake?: boolean;
  prefillCwd?: string;
  prefillRunner?: string;
  prefillModel?: string;
}
export type NativeCardSendOutcome =
  | { status: 'submitted' }
  | { status: 'queued'; commandId: string }
  | { status: 'failed' };

type PendingCommand = NativeSessionSendParams & {
  generation: string;
  attachmentRefs?: NativeChatAttachmentRef[];
  origin?: 'composer' | 'card';
};
/** The last timeline built for a conversation, so the next one can reuse its unchanged parts. */
interface NativeTimelineMemo {
  session?: string;
  entries?: NativeTimelineEntry[];
  rows?: NativeTimelineRow[];
}
const NO_EVENTS: NativeSessionEvent[] = [];
const NO_REQUESTS: NativeSessionEvent[] = [];
const NO_COMMANDS: NativeCommandReceipt[] = [];
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const conversationStorage = createNativeConversationStorage(AsyncStorage);
const cardReceiptStore = createInteractiveCardReceiptStore(AsyncStorage);

export function useNativeConversationController(params: NativeConversationParams) {
  const focused = useSafeIsFocused();
  const client = useConnectionStore((state) => state.client);
  const connection = useConnectionStore((state) => state.status);
  // Connected, or within a short reconnect: the composer stays editable and quiet.
  const heldConnected = useHeldConnection();
  const profile = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const access = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const setupPrefill = useMemo(
    () =>
      params.prefillCwd || params.prefillRunner || params.prefillModel
        ? {
            executionNodeId: params.executionNodeId,
            cwd: params.prefillCwd,
            runner: params.prefillRunner,
            model: params.prefillModel,
          }
        : undefined,
    [params.executionNodeId, params.prefillCwd, params.prefillRunner, params.prefillModel],
  );
  const creation = useNativeSessionSetup(!params.sessionId, setupPrefill);
  const launching = useRef(false);
  const timelineMemo = useRef<NativeTimelineMemo>({});
  /** Reported by the screen, which owns scrolling; read only by the dev proof frame. */
  const followProof = useRef<NativeFollowProof | undefined>(undefined);
  const [draft, setDraft] = useState(params.draft ?? '');
  const [attachments, setAttachments] = useState<CompanionDraftAttachment[]>([]);
  const attachmentsRef = useRef<CompanionDraftAttachment[]>([]);
  const [shareQueueVersion, setShareQueueVersion] = useState(0);
  const stagingShareIdsRef = useRef<Set<string>>(new Set());
  const [sentAttachmentPreviews, setSentAttachmentPreviews] = useState<Record<string, string>>({});
  const sentAttachmentPreviewsRef = useRef<Record<string, string>>({});
  const [pending, setPending] = useState<PendingCommand>();
  const [responses, setResponses] = useState<string[]>([]);
  const [cardReceipts, setCardReceipts] = useState<Record<string, InteractiveCardReceipt>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** Implement runs from a session's start until it opens: one at a time. */
  const [implementing, setImplementing] = useState(false);
  const implementingRef = useRef(false);
  const [ready, setReady] = useState(false);
  const alive = useRef(true);
  const mutation = useRef(false);
  const draftRef = useRef(draft);
  const restoredStorageKeyRef = useRef<string | undefined>(undefined);
  const deferredDraftRequestRef = useRef<ConversationDraftRequest | undefined>(undefined);
  const appliedDraftSeqRef = useRef<number | undefined>(undefined);
  const pendingRef = useRef(pending);
  const responsesRef = useRef(responses);
  const refreshRef = useRef<() => Promise<void>>(async () => undefined);
  // Keep existing draft and delivery-record keys while normalizing the execution target.
  const storedNode = params.executionNodeId ?? 'local';
  const node = storedNode || 'local';
  const storageKey = nativeConversationStorageKey({
    profile,
    gatewayUrl,
    principalId,
    node: storedNode,
    sessionId: params.sessionId,
    runId: params.runId,
    contextId: params.contextId,
    leaseId: params.leaseId,
  });
  const currentStorageKey = useRef(storageKey);
  currentStorageKey.current = storageKey;
  const selection = useMemo<NativeWorkerViewSelection>(
    () => ({
      runId: params.runId ?? '',
      contextId: params.contextId,
      sessionId: params.sessionId,
      executionNodeId: node,
      leaseId: params.leaseId,
      generation: params.generation,
    }),
    [params.runId, params.contextId, params.sessionId, params.leaseId, params.generation, node],
  );
  const linkedRunId = params.runId?.trim() || undefined;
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
  const generation = client?.connectionGeneration;
  const farmConnection = useMemo(
    () =>
      params.runId && client
        ? currentFarmConnection(client, useConnectionStore.getState)
        : undefined,
    [client, generation, connection, profile, principalId, authorityEpoch, params.runId],
  );

  const persist = useCallback(
    async (
      text: string,
      command: PendingCommand | undefined,
      answered: string[],
      debounced = false,
    ) => {
      const content = JSON.stringify({ draft: text, pending: command, responses: answered });
      await (debounced
        ? conversationStorage.writeDebounced(storageKey, content)
        : conversationStorage.write(storageKey, content));
    },
    [storageKey],
  );

  useEffect(() => {
    alive.current = true;
    let restoring = true;
    restoredStorageKeyRef.current = undefined;
    setReady(false);
    setPending(undefined);
    pendingRef.current = undefined;
    setResponses([]);
    responsesRef.current = [];
    setDraft(params.draft ?? '');
    draftRef.current = params.draft ?? '';
    setAttachments([]);
    attachmentsRef.current = [];
    sentAttachmentPreviewsRef.current = {};
    setSentAttachmentPreviews({});
    void (async () => {
      try {
        const saved = await conversationStorage.read(storageKey);
        if (!alive.current || !restoring) return;
        const parsed = saved
          ? (JSON.parse(saved) as SavedConversationControls<PendingCommand>)
          : undefined;
        // Consume one-shot Ask handoff only when opening a concrete conversation.
        const queuedDraft = params.sessionId
          ? takeCompanionCopilotDraftEntry(String(authorityEpoch), params.sessionId)
          : undefined;
        const resolved = resolveRestoredConversationControls({
          saved: parsed,
          routeDraft: params.draft,
          queuedDraft,
          pendingRequest: deferredDraftRequestRef.current,
          lastAppliedSeq: appliedDraftSeqRef.current,
        });
        deferredDraftRequestRef.current = undefined;
        appliedDraftSeqRef.current = resolved.appliedSeq;
        draftRef.current = resolved.draft;
        setDraft(resolved.draft);
        pendingRef.current = resolved.pending;
        setPending(resolved.pending);
        responsesRef.current = resolved.responses;
        setResponses(resolved.responses);
        restoredStorageKeyRef.current = storageKey;
        if (resolved.shouldPersist) {
          await persist(resolved.draft, resolved.pending, resolved.responses);
          if (!alive.current || !restoring) return;
        }
        setReady(true);
      } catch (cause) {
        if (alive.current && restoring)
          setError(`Cannot restore conversation controls: ${message(cause)}`);
      }
    })();
    return () => {
      restoring = false;
      alive.current = false;
      // Flush any debounced draft on unmount/scope change; no mounted UI remains to render an
      // error here, and a subsequent remount's `read()` still waits on and surfaces write failures.
      void conversationStorage.flush(storageKey).catch((cause) => {
        console.warn('[native-conversation] draft flush on unmount failed', cause);
      });
      for (const item of attachmentsRef.current) {
        if (isManagedSharedCacheUri(item.previewUri)) void deleteLocalTempFile(item.previewUri!);
      }
      for (const uri of Object.values(sentAttachmentPreviewsRef.current)) {
        if (isManagedSharedCacheUri(uri)) void deleteLocalTempFile(uri);
      }
    };
  }, [storageKey, params.draft, params.sessionId, authorityEpoch, persist]);

  useEffect(() => {
    const plan = planIncomingDraftRequest({
      request: params.draftRequest,
      lastAppliedSeq: appliedDraftSeqRef.current,
      restored: restoredStorageKeyRef.current === storageKey,
    });
    if (plan.action === 'ignore') return;
    const mergedDraft = mergeIncomingConversationDraft(
      draftRef.current,
      plan.request.text,
      plan.request.preserveExisting,
    );
    if (plan.action === 'defer') {
      deferredDraftRequestRef.current = plan.request;
      draftRef.current = mergedDraft;
      setDraft(mergedDraft);
      return;
    }
    deferredDraftRequestRef.current = undefined;
    appliedDraftSeqRef.current = plan.request.seq;
    draftRef.current = mergedDraft;
    setDraft(mergedDraft);
    void persist(mergedDraft, pendingRef.current, responsesRef.current).catch((cause) => {
      if (alive.current && currentStorageKey.current === storageKey)
        setError(`Cannot save draft: ${message(cause)}`);
    });
  }, [params.draftRequest, persist, storageKey]);

  const historyOwner = getResourceNativeOwnerId();
  const historyQuery = useMemo(
    () =>
      params.sessionId && historyOwner && (!params.runId || worker)
        ? nativeHistoryQuery(
            {
              sessionId: params.sessionId,
              executionNodeId: node,
              ...(worker
                ? {
                    worker: {
                      runId: worker.runId,
                      contextId: worker.contextId,
                      generation: worker.binding.generation ?? '',
                      leaseId: worker.binding.leaseId,
                    },
                  }
                : {}),
            },
            historyOwner,
          )
        : undefined,
    [params.sessionId, params.runId, node, worker, historyOwner],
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
    access,
    params.runId || params.contextId || params.leaseId || params.generation,
  );
  const snapshot = allowed ? historyObservation.data : undefined;
  const transcript: NativeTranscript = {
    events: snapshot?.events ?? NO_EVENTS,
    cursor: snapshot?.cursor ?? 0,
  };
  const historyIdentity = `${node}:${params.sessionId ?? ''}`;
  const sessions = allowed
    ? (inventoryObservation.data?.sessions ?? [])
        .filter((session) => !session.workerManaged)
        .slice()
        .reverse()
    : [];
  const unavailable = (inventoryObservation.data?.unavailableExecutionNodes ?? []).map(
    (item) => `${item.executionNodeId}: ${item.message}`,
  );
  const caughtUp = historyObservation.status === 'ready' && !!snapshot && !snapshot.hasMore;
  const pollError = !allowed
    ? 'This account cannot open a farm worker conversation.'
    : ((params.sessionId ? historyObservation : inventoryObservation).error?.message ?? '');
  refreshRef.current = async () => {
    const query = inventoryQuery;
    if (historyTarget) {
      getResourceCache()?.conversations?.retry(historyTarget);
      return;
    }
    try {
      if (query && getResourceCache()?.read<unknown>(query).error)
        await getResourceCache()?.retry<unknown>(query);
    } catch (cause) {
      if (alive.current && currentStorageKey.current === storageKey) setError(message(cause));
    }
  };
  // Reconcile a journal from accepted observations only. Reconnect never dispatches it.
  useEffect(() => {
    if (!caughtUp || !snapshot || !ready) return;
    const command = pendingRef.current;
    const receipt = snapshot.commands.find(
      (item) => item.commandId === command?.commandId && item.generation === command?.generation,
    );
    if (
      command &&
      nativeCommandLockSettled(command, snapshot.session.generation, receipt, snapshot.events)
    ) {
      pendingRef.current = undefined;
      setPending(undefined);
      // The host failed it unseen (the session closed while it was queued): back to the composer,
      // unless the command originated from an interactive card (never clobber the active draft).
      if (nativeMessageDropped(receipt) && command.origin !== 'card') {
        draftRef.current = command.text;
        setDraft(command.text);
      }
      void persist(draftRef.current, undefined, responsesRef.current).catch((cause) => {
        if (alive.current && currentStorageKey.current === storageKey) setError(message(cause));
      });
    }
  }, [caughtUp, snapshot, ready, persist]);

  const session = snapshot?.session;
  const cardReceiptsRef = useRef(cardReceipts);
  cardReceiptsRef.current = cardReceipts;
  const updateCardReceipts = useCallback(
    (
      updater: (
        current: Record<string, InteractiveCardReceipt>,
      ) => Record<string, InteractiveCardReceipt>,
    ) => {
      setCardReceipts((current) => {
        const next = updater(current);
        cardReceiptsRef.current = next;
        return next;
      });
    },
    [],
  );
  const cardSessionScope = `${session?.executionNodeId ?? ''}:${session?.id ?? ''}`;
  const cardSessionScopeRef = useRef(cardSessionScope);
  cardSessionScopeRef.current = cardSessionScope;
  const latestCommandsRef = useRef<readonly NativeCommandReceipt[]>(NO_COMMANDS);
  latestCommandsRef.current = snapshot?.commands ?? NO_COMMANDS;
  const latestEventsRef = useRef<readonly NativeSessionEvent[]>(NO_EVENTS);
  latestEventsRef.current = transcript.events;
  const historyTargetRef = useRef(historyTarget);
  historyTargetRef.current = historyTarget;

  const reconcileScopedQueuedReceipts = useCallback(
    (
      source: Record<string, InteractiveCardReceipt>,
      activeScope: string,
      commands: readonly NativeCommandReceipt[],
      events: readonly NativeSessionEvent[],
    ) => {
      if (!activeScope || activeScope === ':') {
        return { next: source, changed: false, promoted: [], removed: [] };
      }
      const prefix = `${activeScope}:`;
      let changed = false;
      const next: Record<string, InteractiveCardReceipt> = {};
      const promoted: Array<[string, InteractiveCardReceipt]> = [];
      const removed: string[] = [];
      for (const [key, item] of Object.entries(source)) {
        if (item.phase !== 'queued' || !key.startsWith(prefix)) {
          next[key] = item;
          continue;
        }
        const reconciled = reconcileQueuedCardReceipt(item, commands, events);
        if (reconciled !== item) changed = true;
        if (reconciled) {
          next[key] = reconciled;
          if (reconciled.phase === 'submitted') {
            promoted.push([key, reconciled]);
          }
        } else {
          removed.push(key);
        }
      }
      return { next: changed ? next : source, changed, promoted, removed };
    },
    [],
  );

  useEffect(() => {
    let active = true;
    void cardReceiptStore.load().then((persisted) => {
      if (!active || !alive.current) return;
      const entries = Object.entries(persisted);
      if (entries.length === 0) return;
      const merged = { ...persisted, ...cardReceiptsRef.current };
      const { next, promoted, removed } = reconcileScopedQueuedReceipts(
        merged,
        cardSessionScopeRef.current,
        latestCommandsRef.current,
        latestEventsRef.current,
      );
      cardReceiptsRef.current = next;
      setCardReceipts(next);
      for (const [key, settled] of promoted) {
        void cardReceiptStore.save(key, settled);
      }
      for (const key of removed) {
        void cardReceiptStore.remove(key);
      }
    });
    return () => {
      active = false;
    };
  }, [cardSessionScope, reconcileScopedQueuedReceipts]);

  useEffect(() => {
    if (!snapshot) return;
    const { next, changed, promoted, removed } = reconcileScopedQueuedReceipts(
      cardReceiptsRef.current,
      cardSessionScope,
      snapshot.commands,
      transcript.events,
    );
    if (!changed) return;
    cardReceiptsRef.current = next;
    setCardReceipts(next);
    for (const [key, settled] of promoted) {
      void cardReceiptStore.save(key, settled);
    }
    for (const key of removed) {
      void cardReceiptStore.remove(key);
    }
  }, [snapshot, transcript.events, cardSessionScope, reconcileScopedQueuedReceipts]);

  const multimodal = useMemo(
    () =>
      nativeMultimodalCapabilities(
        session?.runner,
        session?.observedModel ?? session?.model,
        session?.capabilities,
      ),
    [session?.runner, session?.observedModel, session?.model, session?.capabilities],
  );
  const workerControl = worker && nativeWorkerViewControl(worker, session);
  const writable = nativeConversationWritable({
    allowed,
    ready,
    connected: heldConnected,
    history: historyObservation,
    snapshot,
    run: params.runId ? runObservation : undefined,
    workerControl: !!workerControl,
  });
  const target: NativeSessionTargetParams = {
    sessionId: params.sessionId ?? '',
    executionNodeId: node,
    ...(workerControl ? { worker: workerControl } : {}),
  };
  const cwd = session?.cwd;
  /** File links and turn diffs read the session's folder with the history's worker pin. */
  const workspace = useMemo((): NativeWorkspaceTarget | undefined => {
    if (!params.sessionId || !cwd) return undefined;
    const target: NativeWorkspaceTarget = {
      sessionId: params.sessionId,
      executionNodeId: node,
      cwd,
      ...(worker
        ? {
            worker: {
              runId: worker.runId,
              contextId: worker.contextId,
              generation: worker.binding.generation ?? '',
              leaseId: worker.binding.leaseId,
            },
          }
        : {}),
    };
    return workspaceAllowsMethod(access, Methods.NATIVE_SESSION_WORKSPACE_READ, target)
      ? target
      : undefined;
  }, [params.sessionId, node, cwd, worker, access]);
  const turnDiffs =
    workspace && workspaceAllowsMethod(access, Methods.NATIVE_SESSION_TURN_DIFF, workspace)
      ? workspace
      : undefined;
  /** `history`: "exact" for actions on the snapshot on screen; "current" for a new message. */
  const assertCurrentControls = (history: 'exact' | 'current' = 'exact') => {
    const live = useConnectionStore.getState();
    if (
      !client ||
      !alive.current ||
      live.client !== client ||
      live.status !== 'connected' ||
      client.connectionState !== 'connected' ||
      client.connectionGeneration !== generation ||
      live.activeProfileId !== profile ||
      live.principalId !== principalId ||
      live.authorityEpoch !== authorityEpoch
    )
      throw new Error('The conversation connection changed. Reopen it before acting.');
    const observation = historyTarget
      ? getResourceCache()?.conversations?.read(historyTarget)
      : undefined;
    if (
      !historyQuery ||
      !(history === 'exact'
        ? nativeHistoryCanAct(observation, snapshot, live.status === 'connected')
        : nativeHistoryCanSend(observation, snapshot, live.status === 'connected'))
    )
      throw new Error('Wait for current conversation history before acting.');
    if (!params.runId) return;
    if (!farmConnection?.()) throw new Error('The worker conversation connection changed.');
    const current = currentWorker();
    if (
      !current ||
      !sameNativeWorkerViewBinding(worker, current) ||
      !nativeWorkerViewControl(current, session)
    )
      throw new Error('Wait for the current worker conversation before acting.');
  };
  const resume = useNativeSessionResume(
    session,
    caughtUp && !pollError && !busy,
    !params.runId,
    assertCurrentControls,
  );
  const mutate = async (action: () => Promise<void>, history: 'exact' | 'current' = 'exact') => {
    if (!client || !writable || mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      await conversationStorage.transition(storageKey, async () => {
        assertCurrentControls(history);
        await action();
      });
    } catch (cause) {
      if (alive.current && currentStorageKey.current === storageKey) setError(message(cause));
    } finally {
      mutation.current = false;
      if (alive.current && currentStorageKey.current === storageKey) {
        setBusy(false);
        await refreshRef.current();
      }
    }
  };
  const updateAttachment = useCallback(
    (attachmentId: string, patch: Partial<CompanionDraftAttachment>) => {
      const next = attachmentsRef.current.map((item) =>
        item.attachmentId === attachmentId ? { ...item, ...patch } : item,
      );
      attachmentsRef.current = next;
      if (alive.current) setAttachments(next);
    },
    [],
  );

  const uploadOneAttachment = useCallback(
    async (attachmentId: string): Promise<NativeChatAttachmentRef | undefined> => {
      const current = attachmentsRef.current.find((item) => item.attachmentId === attachmentId);
      if (!current || !client || !params.sessionId) return undefined;
      if (current.status === 'uploaded' && current.ref) return current.ref;
      const keyAtStart = currentStorageKey.current;
      updateAttachment(attachmentId, { status: 'uploading', progress: 0, error: undefined });
      try {
        const ref = await uploadCompanionAttachment(client, target, current, (progress) => {
          if (currentStorageKey.current === keyAtStart) {
            updateAttachment(attachmentId, { progress });
          }
        });
        if (currentStorageKey.current === keyAtStart) {
          // Drop raw base64 bytes from React state once staged on the execution node.
          updateAttachment(attachmentId, { status: 'uploaded', progress: 1, ref, base64: '' });
        }
        return ref;
      } catch (cause) {
        if (currentStorageKey.current === keyAtStart) {
          updateAttachment(attachmentId, { status: 'error', error: message(cause) });
        }
        return undefined;
      }
    },
    [client, params.sessionId, target, updateAttachment],
  );

  const addAttachment = useCallback(
    (payload: NativeAttachmentPayloadInput, options?: { deferUpload?: boolean }) => {
      const created = createCompanionDraftAttachment({
        ...payload,
        existingCount: attachmentsRef.current.length,
        capabilities: multimodal,
      });
      if (created.error || !created.attachment) {
        setError(created.error ?? 'Could not attach file.');
        return;
      }
      setError('');
      const next = [...attachmentsRef.current, created.attachment];
      attachmentsRef.current = next;
      setAttachments(next);
      if (!options?.deferUpload) {
        void uploadOneAttachment(created.attachment.attachmentId);
      }
    },
    [multimodal, uploadOneAttachment],
  );

  const removeAttachment = useCallback((attachmentId: string) => {
    const removed = attachmentsRef.current.find((item) => item.attachmentId === attachmentId);
    const next = attachmentsRef.current.filter((item) => item.attachmentId !== attachmentId);
    attachmentsRef.current = next;
    setAttachments(next);
    if (isManagedSharedCacheUri(removed?.previewUri)) {
      void deleteLocalTempFile(removed!.previewUri!);
    }
  }, []);

  useEffect(() => {
    if (!params.consumeSharedIntake) return;
    return subscribeCopilotShareQueue(() => setShareQueueVersion((v) => v + 1));
  }, [params.consumeSharedIntake]);

  useEffect(() => {
    if (
      !params.consumeSharedIntake ||
      !params.sessionId ||
      !ready ||
      !session ||
      !writable ||
      !nativeSendLabel(session.state) ||
      Boolean(pending) ||
      busy
    ) {
      return;
    }
    const queued = peekCopilotShares(authorityEpoch).filter(
      (entry) => !stagingShareIdsRef.current.has(entry.id),
    );
    if (queued.length === 0) return;
    for (const entry of queued) {
      stagingShareIdsRef.current.add(entry.id);
    }
    const keyAtStart = currentStorageKey.current;
    const stillTargeted = () =>
      alive.current &&
      currentStorageKey.current === keyAtStart &&
      !mutation.current &&
      !pendingRef.current;
    void stageSharedEntriesForComposer({
      entries: queued,
      capabilities: multimodal,
      existingAttachmentCount: attachmentsRef.current.length,
      getFileSize: getLocalFileSize,
      readAsBase64: readLocalFileBase64,
      deleteFile: deleteLocalTempFile,
      shouldContinue: stillTargeted,
      onAttach: (payload) => {
        // Keep externally shared attachments local until the user explicitly taps Send.
        addAttachment(payload, { deferUpload: true });
      },
      onApplyDraft: (text) => {
        const merged = mergeIncomingConversationDraft(draftRef.current, text, true);
        draftRef.current = merged;
        setDraft(merged);
        void persist(merged, pendingRef.current, responsesRef.current).catch((cause) => {
          if (stillTargeted()) {
            setError(`Cannot save draft: ${message(cause)}`);
          }
        });
      },
      onEntryAccepted: (entryId) => {
        removeCopilotShareById(entryId);
      },
      onNotice: (notice) => {
        setError(notice);
      },
    }).finally(() => {
      for (const entry of queued) {
        stagingShareIdsRef.current.delete(entry.id);
      }
    });
  }, [
    addAttachment,
    authorityEpoch,
    busy,
    multimodal,
    params.consumeSharedIntake,
    params.sessionId,
    pending,
    persist,
    ready,
    session,
    shareQueueVersion,
    writable,
  ]);

  const retryAttachment = useCallback(
    (attachmentId: string) => {
      void uploadOneAttachment(attachmentId);
    },
    [uploadOneAttachment],
  );

  /** `steer`: the message joins the running turn when the host can take it there. */
  /** A message for a session: its target, generation and a new command ID. */
  const newCommand = (
    to: NativeSessionTargetParams,
    generation: string,
    text: string,
    attachmentRefs?: NativeChatAttachmentRef[],
    origin: 'composer' | 'card' = 'composer',
  ): PendingCommand => ({
    ...to,
    generation,
    commandId: `mobile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    text,
    ...(origin === 'card' ? { origin: 'card' } : {}),
    ...(attachmentRefs?.length
      ? {
          attachments: attachmentRefs.map((ref) => ({ attachmentId: ref.attachmentId })),
          attachmentRefs,
        }
      : {}),
  });
  /** Sends a message already kept as its conversation's pending one. */
  const deliver = (command: PendingCommand, delivery?: 'steer') => {
    const { generation: _, attachmentRefs: _refs, origin: _origin, ...request } = command;
    return client!.request<NativeSessionSendResult>(
      Methods.NATIVE_SESSION_SEND,
      { ...request, ...(delivery ? { delivery } : {}) },
      30_000,
    );
  };
  const restoreOverrideDraft = async (text: string) => {
    if (!text.trim() || currentStorageKey.current !== storageKey) return;
    draftRef.current = text;
    if (alive.current) setDraft(text);
    try {
      await conversationStorage.transition(storageKey, async () => {
        if (currentStorageKey.current !== storageKey) return;
        await persist(text, pendingRef.current, responsesRef.current);
      });
    } catch (storageFailure) {
      if (alive.current && currentStorageKey.current === storageKey) {
        setError(`Cannot save draft: ${message(storageFailure)}`);
      }
    }
  };
  const send = async (
    delivery?: 'steer',
    overrideText?: string,
    format?: (t: string) => string,
  ) => {
    const hasOverride = overrideText !== undefined && overrideText.trim().length > 0;
    if (!client || !writable || mutation.current) {
      if (hasOverride) await restoreOverrideDraft(overrideText);
      else
        await conversationStorage.flush(storageKey).catch((cause) => {
          if (alive.current && currentStorageKey.current === storageKey)
            setError(`Cannot save draft: ${message(cause)}`);
        });
      return;
    }
    let overrideResolved = false;
    await mutate(async () => {
      const trimmed = (overrideText !== undefined ? overrideText : draftRef.current).trim();
      const currentAttachments = attachmentsRef.current;
      if (
        !session ||
        !nativeSendLabel(session.state) ||
        pendingRef.current ||
        (!trimmed && !currentAttachments.length)
      ) {
        if (hasOverride) {
          overrideResolved = true;
          draftRef.current = overrideText;
          if (alive.current && currentStorageKey.current === storageKey) setDraft(overrideText);
          await persist(overrideText, pendingRef.current, responsesRef.current);
        }
        return;
      }
      if (currentAttachments.some((item) => item.status === 'uploading'))
        throw new Error('Wait for attachments to finish uploading before sending.');
      const uploadedRefs: NativeChatAttachmentRef[] = [];
      for (const item of currentAttachments) {
        const ref =
          item.status === 'uploaded' && item.ref
            ? item.ref
            : await uploadOneAttachment(item.attachmentId);
        if (!ref)
          throw new Error(`Attachment "${item.filename}" failed to upload. Retry or remove it.`);
        uploadedRefs.push(ref);
      }
      const outbound = trimmed && format ? format(trimmed) : trimmed;
      const command = newCommand(target, session.generation, outbound, uploadedRefs);
      pendingRef.current = command;
      setPending(command);
      draftRef.current = '';
      setDraft('');
      const previewPatch: Record<string, string> = {};
      for (const item of currentAttachments)
        if (item.previewUri && !item.previewUri.startsWith('data:'))
          previewPatch[item.attachmentId] = item.previewUri;
      if (Object.keys(previewPatch).length) {
        setSentAttachmentPreviews((prev) => {
          const next = pruneSentAttachmentPreviews(prev, previewPatch);
          sentAttachmentPreviewsRef.current = next;
          const retainedUris = new Set(Object.values(next));
          for (const prevUri of Object.values(prev)) {
            if (!retainedUris.has(prevUri) && isManagedSharedCacheUri(prevUri)) {
              void deleteLocalTempFile(prevUri);
            }
          }
          return next;
        });
      }
      attachmentsRef.current = [];
      setAttachments([]);
      let issued = false;
      try {
        await persist('', command, responsesRef.current);
        assertCurrentControls('current');
        issued = true;
        overrideResolved = true;
        await deliver(command, delivery);
      } catch (cause) {
        // Never sent: the message goes back to the composer instead of waiting on a delivery.
        if (!issued) {
          overrideResolved = true;
          pendingRef.current = undefined;
          draftRef.current = trimmed;
          attachmentsRef.current = currentAttachments;
          if (alive.current) {
            setPending(undefined);
            setDraft(trimmed);
            setAttachments(currentAttachments);
          }
          try {
            await persist(trimmed, undefined, responsesRef.current);
          } catch (storageFailure) {
            throw new AggregateError([cause, storageFailure], 'Cannot restore the unsent message.');
          }
        }
        throw cause;
      }
    }, 'current');
    if (hasOverride && !overrideResolved) {
      await restoreOverrideDraft(overrideText);
    }
  };
  const sendText = async (text: string): Promise<NativeCardSendOutcome> => {
    let outcome: NativeCardSendOutcome = { status: 'failed' };
    await mutate(async () => {
      const trimmed = text.trim();
      if (!session || !nativeSendLabel(session.state) || pendingRef.current || !trimmed) return;
      const command = newCommand(target, session.generation, trimmed, undefined, 'card');
      pendingRef.current = command;
      setPending(command);
      let issued = false;
      try {
        await persist(draftRef.current, command, responsesRef.current);
        assertCurrentControls('current');
        issued = true;
        const result = await deliver(command);
        outcome =
          result?.queued && !result.submitted
            ? { status: 'queued', commandId: result.commandId || command.commandId }
            : { status: 'submitted' };
      } catch (cause) {
        if (!issued) {
          pendingRef.current = undefined;
          if (alive.current) setPending(undefined);
          try {
            await persist(draftRef.current, undefined, responsesRef.current);
          } catch (storageFailure) {
            throw new AggregateError([cause, storageFailure], 'Cannot restore pending state.');
          }
        }
        throw cause;
      }
    }, 'current');
    return outcome;
  };
  const sendTextRef = useRef(sendText);
  sendTextRef.current = sendText;
  const submitCard = useCallback(
    async (cardKey: string, replyText: string, summary: string): Promise<NativeCardSendOutcome> => {
      const originScope = cardSessionScopeRef.current;
      const outcome = await sendTextRef.current(replyText);
      const sameScope = alive.current && cardSessionScopeRef.current === originScope;
      if (outcome.status === 'submitted') {
        const nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
        void cardReceiptStore.save(cardKey, nextReceipt);
        if (sameScope) {
          updateCardReceipts((current) => ({ ...current, [cardKey]: nextReceipt }));
        }
        return sameScope ? outcome : { status: 'failed' };
      }
      if (outcome.status === 'queued') {
        const cachedData = historyTargetRef.current
          ? getResourceCache()?.conversations?.read(historyTargetRef.current)?.data
          : undefined;
        const commands = cachedData?.commands ?? latestCommandsRef.current;
        const events = cachedData?.events ?? latestEventsRef.current;
        const queuedReceipt: InteractiveCardReceipt = {
          phase: 'queued',
          commandId: outcome.commandId,
          summary,
        };
        const reconciled = reconcileQueuedCardReceipt(queuedReceipt, commands, events);
        if (!reconciled) {
          return { status: 'failed' };
        }
        if (reconciled.phase === 'submitted') {
          void cardReceiptStore.save(cardKey, reconciled);
          if (sameScope) {
            updateCardReceipts((current) => ({ ...current, [cardKey]: reconciled }));
          }
          return sameScope ? { status: 'submitted' } : { status: 'failed' };
        }
        void cardReceiptStore.save(cardKey, reconciled);
        if (sameScope) {
          updateCardReceipts((current) => ({ ...current, [cardKey]: reconciled }));
        }
        return sameScope ? outcome : { status: 'failed' };
      }
      return outcome;
    },
    [updateCardReceipts],
  );
  const dismissCard = useCallback(
    (cardKey: string) => {
      const dismissed: InteractiveCardReceipt = { phase: 'dismissed' };
      updateCardReceipts((current) => ({ ...current, [cardKey]: dismissed }));
      void cardReceiptStore.save(cardKey, dismissed);
    },
    [updateCardReceipts],
  );
  const retry = () =>
    mutate(async () => {
      const command = pendingRef.current;
      if (!command || !session || command.generation !== session.generation) return;
      await persist(draftRef.current, command, responsesRef.current);
      assertCurrentControls('current');
      await deliver(command);
    }, 'current');
  const respond = (requestId: string, response: NativeSessionResponse) =>
    mutate(async () => {
      const request = snapshot?.pendingRequests.find((item) => item.request?.id === requestId);
      if (
        !request ||
        request.generation !== session?.generation ||
        responsesRef.current.includes(requestId) ||
        request.responseState === 'unknown'
      )
        return;
      if (
        request.type === 'question.requested'
          ? !session?.capabilities.questions
          : !session?.capabilities.approvals
      )
        return;
      const answered = [...responsesRef.current, requestId];
      responsesRef.current = answered;
      setResponses(answered);
      let issued = false;
      try {
        await persist(draftRef.current, pendingRef.current, answered);
        assertCurrentControls();
        issued = true;
        await client!.request(
          Methods.NATIVE_SESSION_RESPOND,
          { ...target, requestId, ...response },
          30_000,
        );
      } catch (cause) {
        if (!issued) {
          const unsent = responsesRef.current.filter((id) => id !== requestId);
          responsesRef.current = unsent;
          if (alive.current) setResponses(unsent);
          try {
            await persist(draftRef.current, pendingRef.current, unsent);
          } catch (storageFailure) {
            throw new AggregateError([cause, storageFailure], 'Cannot restore the unsent answer.');
          }
        }
        throw cause;
      }
    });
  /** Edit: the host removes the queued message, and reconciling its receipt restores the text. */
  const edit = () =>
    mutate(async () => {
      const command = pendingRef.current;
      const queued = snapshot?.commands.find((item) => item.commandId === command?.commandId);
      if (command && nativeMessageCancelable(session, queued))
        await client!.request(
          Methods.NATIVE_SESSION_CANCEL,
          { ...target, commandId: command.commandId },
          30_000,
        );
    });
  /** What another conversation opens with: a draft carried over, or its first pending message. */
  const saveConversation = (
    next: NativeSessionInfo,
    content: { draft: string; pending?: PendingCommand; responses: string[] },
  ) =>
    conversationStorage.write(
      nativeConversationStorageKey({
        profile,
        gatewayUrl,
        principalId,
        node: next.executionNodeId,
        sessionId: next.id,
      }),
      JSON.stringify(content),
    );
  const deliverFirstMessage = async (next: NativeSessionInfo, text: string) => {
    const command = newCommand(
      { sessionId: next.id, executionNodeId: next.executionNodeId },
      next.generation,
      text,
    );
    try {
      await saveConversation(next, { draft: '', pending: command, responses: [] });
    } catch (cause) {
      setError(
        `The session started, but its first message could not be saved: ${message(cause)}. Open it from the session list.`,
      );
      return false;
    }
    try {
      await deliver(command);
    } catch (cause) {
      // The pending command keeps its id when the conversation reconciles uncertain delivery.
      setError(`First-message delivery is unconfirmed: ${message(cause)}`);
    }
    return true;
  };
  // Built once per transcript change, never while typing. Unchanged entries and rows stay the same
  // objects, so a streamed delta re-renders only the row it extends.
  const { entries, rows, work } = useMemo(() => {
    const previous: NativeTimelineMemo =
      timelineMemo.current.session === historyIdentity ? timelineMemo.current : {};
    const entries = projectNativeTimeline(transcript.events, previous.entries);
    const rows = nativeTimelineRows(entries, previous.rows);
    timelineMemo.current = { session: historyIdentity, entries, rows };
    return { entries, rows, work: nativeWork(transcript.events) };
  }, [transcript.events, historyIdentity]);
  const sendLabel = nativeSendLabel(session?.state);
  const receipt = snapshot?.commands.find((item) => item.commandId === pending?.commandId);
  /** The pending message, until the conversation shows it. */
  const pendingText =
    pending && !nativeMessageShown(transcript.events, pending.commandId) ? pending.text : undefined;
  const uploadingAttachments = attachments.some((item) => item.status === 'uploading');
  const canSendInput = writable && !!sendLabel && !pending && !busy;
  const canSend =
    canSendInput && !uploadingAttachments && (!!draft.trim() || attachments.length > 0);
  const proofSnapshot = {
    focused,
    observation: runObservation,
    selection,
    worker,
    session,
    timeline: entries,
    cursor: transcript.cursor,
    eventCount: transcript.events.length,
    pageReadCount: snapshot?.historyRead?.pageReadCount ?? 0,
    pageAfters: snapshot?.historyRead?.pageAfters ?? [],
    historyObservation,
    historyQuery,
    commands: snapshot?.commands ?? [],
    draft,
    pendingCommandId: pending?.commandId,
    pendingText,
    responses,
    ready,
    caughtUp,
    writable,
    canSend,
    resumeAvailable: resume.viewModel.available,
    resumeReady: resume.viewModel.ready,
    busy,
  };
  const proof = useRef(proofSnapshot);
  proof.current = proofSnapshot;
  useEffect(() => {
    if (__DEV__ && (params.runId || params.sessionId))
      return observeNativeConversationProof((params.runId || params.sessionId)!, () => ({
        ...proof.current,
        follow: followProof.current,
      }));
  }, [params.runId, params.sessionId, storageKey]);
  return {
    viewModel: {
      sessions,
      unavailable,
      creation: creation.viewModel,
      resume: resume.viewModel,
      session,
      entries,
      rows,
      events: transcript.events,
      commands: snapshot?.commands ?? NO_COMMANDS,
      work,
      workspace,
      turnDiffs,
      requests: snapshot?.pendingRequests ?? NO_REQUESTS,
      responses,
      cardReceipts,
      draft,
      attachments,
      multimodal,
      sentAttachmentPreviews,
      pending,
      pendingText,
      pendingAttachments: pending?.attachmentRefs,
      receipt,
      canRetry: nativeRetryAvailable(receipt),
      canEdit: nativeMessageCancelable(session, receipt),
      canSteerQueued: nativeQueuedSteerAvailable(
        session,
        receipt,
        writable,
        busy,
        snapshot?.commands,
      ),
      error: nativeConversationError(
        {
          action: error,
          read: pollError,
          creation: creation.viewModel.error,
          resume: resume.viewModel.error,
        },
        heldConnected,
        allowed,
      ),
      busy,
      focused,
      ready,
      connected: heldConnected,
      writable,
      canSendInput,
      canSend,
      canSteer: canSend && nativeSteerAvailable(session, snapshot?.pendingRequests),
      /** The proposal Implement is offered on, while a new session can start. */
      implementKey:
        // Kept while Implement runs, so its button stays, labelled, until the new session opens.
        session && (implementing || (resume.viewModel.implementReady && writable))
          ? nativeImplementableKey(session, rows, snapshot?.pendingRequests, Boolean(pending))
          : undefined,
      implementing,
      steerable: nativeSessionSupportsSteer(session),
      sendLabel: sendLabel ?? 'Send',
      canStop:
        writable &&
        !!session?.capabilities.interrupt &&
        ['running', 'waiting'].includes(session.state) &&
        !busy,
      workerLabel: worker
        ? `${worker.label}${snapshot?.scope?.released || worker.readOnly ? ' · Task history' : ''}`
        : undefined,
      historyObservation,
      history: historyObservation.history,
      historyNotice: nativeConversationOmissionNotice(snapshot),
      inventoryObservation,
      runObservation: params.runId ? runObservation : undefined,
      runProgress,
      runProgressError,
      runProgressStale,
    },
    actions: {
      creation: {
        ...creation.actions,
        create: async (prompt: string) => {
          if (!prompt.trim() || launching.current || !client) return;
          launching.current = true;
          try {
            const generation = client.connectionGeneration;
            const next = await creation.actions.create();
            if (!next || !alive.current || client.connectionGeneration !== generation) return;
            if (!(await deliverFirstMessage(next, prompt.trim()))) return;
            return alive.current && client.connectionGeneration === generation ? next : undefined;
          } finally {
            launching.current = false;
          }
        },
      },
      resume: {
        profiles: resume.actions.profiles,
        resume: async () => {
          const generation = client?.connectionGeneration;
          const next = await resume.actions.resume();
          if (!next || !alive.current || client?.connectionGeneration !== generation) return;
          try {
            await saveConversation(next, { draft: draftRef.current, responses: [] });
            if (alive.current && client?.connectionGeneration === generation) return next;
          } catch (cause) {
            if (alive.current)
              setError(
                `Conversation resumed, but the draft could not be saved: ${message(cause)}. Open it from the session list.`,
              );
          }
        },
        /**
         * Implement: a new default-mode session whose first message is the plan, kept as that
         * conversation's pending message before it is sent, as a typed one is. One at a time,
         * from the session's start until it opens. A message that cannot be kept leaves the
         * reader here, with the plan. One whose send is unconfirmed opens anyway: the new
         * conversation shows its delivery and retries it under the same command ID.
         */
        implement: async (plan: string) => {
          if (implementingRef.current) return;
          implementingRef.current = true;
          setImplementing(true);
          try {
            const generation = client?.connectionGeneration;
            const next = await resume.actions.implement();
            if (!next || !alive.current || client?.connectionGeneration !== generation) return;
            if (!(await deliverFirstMessage(next, nativeImplementPrompt(plan)))) return;
            // A reader who left this screen meanwhile is not taken to the new conversation.
            return alive.current ? next : undefined;
          } finally {
            implementingRef.current = false;
            if (alive.current) setImplementing(false);
          }
        },
      },
      readSaved: async (after?: number) => {
        if (!historyTarget) return;
        const start =
          after ??
          snapshot?.omissions?.[0]?.after ??
          Math.max(snapshot?.scope?.startAfter ?? 0, (snapshot?.historyBefore ?? 200) - 200);
        try {
          await getResourceCache()?.conversations?.readPage(historyTarget, start);
        } catch (cause) {
          if (alive.current && currentStorageKey.current === storageKey) setError(message(cause));
        }
      },
      dismissSaved: () => {
        if (historyTarget) getResourceCache()?.conversations?.dismissHistory(historyTarget);
      },
      refresh: () => refreshRef.current(),
      retryRun: async () => {
        if (!runQuery && !progressQuery) return;
        const cache = getResourceCache();
        try {
          if (runQuery && cache?.read(runQuery).error) await cache.retry(runQuery);
          if (progressQuery && cache?.read(progressQuery).error) await cache.retry(progressQuery);
          if (alive.current) await refreshRef.current();
        } catch (cause) {
          if (alive.current && currentStorageKey.current === storageKey) setError(message(cause));
        }
      },
      send,
      sendText,
      submitCard,
      dismissCard,
      addAttachment,
      removeAttachment,
      retryAttachment,
      retry,
      edit,
      respond,
      reportFollow: (follow: NativeFollowProof) => {
        followProof.current = follow;
      },
      setDraft: (value: string) => {
        draftRef.current = value;
        setDraft(value);
        void persist(value, pendingRef.current, responsesRef.current, true).catch((cause) => {
          if (alive.current) setError(`Cannot save draft: ${message(cause)}`);
        });
      },
      saveDraft: () =>
        persist(draftRef.current, pendingRef.current, responsesRef.current).catch((cause) =>
          setError(message(cause)),
        ),
      stop: () =>
        mutate(async () => {
          if (session?.capabilities.interrupt)
            await client!.request(Methods.NATIVE_SESSION_INTERRUPT, target, 30_000);
        }),
    },
  };
}
