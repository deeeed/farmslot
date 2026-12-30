import { useEffect, useMemo, useRef, useState } from 'react';

import { nativeConversationWritable } from '../../lib/native-conversation';
import { nativeConversationStorageKey } from '../../lib/native-conversation-storage';
import { getResourceCache } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useHeldConnection } from '../../store/held-connection';

import {
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  type NativeConversationParams,
} from './native-conversation-controller.types';
import {
  assertCurrentConversationControls,
  buildSetupPrefill,
  RECONNECTING_NOTICE,
  resolveConversationNode,
} from './native-conversation-controller-helpers';
import { useNativeSendUpdates } from './native-conversation-sends';
import { buildConversationViewModel, deriveComposerStatus } from './native-conversation-view-model';
import { useNativeConversationActions } from './use-native-conversation-actions';
import { useNativeConversationAttachments } from './use-native-conversation-attachments';
import { useNativeConversationCards } from './use-native-conversation-cards';
import { useNativeConversationDrafts } from './use-native-conversation-drafts';
import { useDevProofObserver } from './use-native-conversation-lifecycle';
import { useNativeConversationStreaming } from './use-native-conversation-streaming';
import { useNativeSessionResume } from './use-native-session-resume';
import { useNativeSessionSetup } from './use-native-session-setup';
import { useNativeSessionWatches } from './use-native-session-watches';

export type {
  NativeCardSendOutcome,
  NativeConversationParams,
} from './native-conversation-controller.types';

function useConversationConnection(): ConversationConnectionContext {
  const client = useConnectionStore((state) => state.client);
  const connection = useConnectionStore((state) => state.status);
  // Connected, or within a short reconnect: the composer stays editable and quiet.
  const heldConnected = useHeldConnection();
  const profile = useConnectionStore((state) => state.activeProfileId);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const principalId = useConnectionStore((state) => state.principalId);
  const access = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  return {
    client,
    connection,
    heldConnected,
    profile,
    gatewayUrl,
    principalId,
    access,
    authorityEpoch,
    generation: client?.connectionGeneration,
  };
}

function useConversationScope(
  params: NativeConversationParams,
  conn: ConversationConnectionContext,
) {
  const setupPrefill = useMemo(
    () => buildSetupPrefill(params),
    [params.executionNodeId, params.prefillCwd, params.prefillRunner, params.prefillModel],
  );
  const creation = useNativeSessionSetup(!params.sessionId, setupPrefill);
  const { storedNode, node } = resolveConversationNode(params.executionNodeId);
  const storageKey = nativeConversationStorageKey({
    profile: conn.profile,
    gatewayUrl: conn.gatewayUrl,
    principalId: conn.principalId,
    node: storedNode,
    sessionId: params.sessionId,
    runId: params.runId,
    contextId: params.contextId,
    leaseId: params.leaseId,
  });
  const alive = useRef(true);
  const mutation = useRef(false);
  const currentStorageKey = useRef(storageKey);
  currentStorageKey.current = storageKey;
  const refreshRef = useRef<() => Promise<void>>(async () => undefined);
  const reopenCardsRef = useRef<ConversationSharedRefs['reopenCardsRef']['current']>(
    () => undefined,
  );
  const refs = useRef<ConversationSharedRefs>({
    alive,
    mutation,
    currentStorageKey,
    refreshRef,
    reopenCardsRef,
  }).current;
  return { creation, node, storageKey, refs };
}

function useConversationOrchestration(
  params: NativeConversationParams,
  conn: ConversationConnectionContext,
  focused: boolean,
) {
  const { creation, node, storageKey, refs } = useConversationScope(params, conn);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const streaming = useNativeConversationStreaming({
    params,
    conn,
    focused,
    node,
    storageKey,
    refs,
    setError,
  });
  const drafts = useNativeConversationDrafts({
    params,
    storageKey,
    authorityEpoch: conn.authorityEpoch,
    caughtUp: streaming.caughtUp,
    snapshot: streaming.snapshot,
    busy,
    refs,
    setError,
  });
  useEffect(() => {
    if (conn.connection === 'connected')
      setError((shown) => (shown === RECONNECTING_NOTICE ? '' : shown));
  }, [conn.connection, conn.generation]);
  const liveSnapshot = useRef<typeof streaming.snapshot>(undefined);
  if (streaming.historyObservation.conversation) liveSnapshot.current = streaming.snapshot;
  const writable = nativeConversationWritable({
    allowed: streaming.allowed,
    ready: drafts.ready,
    connected: conn.heldConnected,
    history: streaming.historyObservation,
    snapshot: streaming.snapshot,
    run: params.runId ? streaming.runObservation : undefined,
    workerControl: !!streaming.workerControl,
    liveUntilDrop: !!streaming.snapshot && liveSnapshot.current === streaming.snapshot,
  });
  const attachments = useNativeConversationAttachments({
    params,
    client: conn.client,
    authorityEpoch: conn.authorityEpoch,
    storageKey,
    target: streaming.target,
    session: streaming.session,
    multimodal: streaming.multimodal,
    writable,
    busy,
    refs,
    drafts,
    setError,
  });
  return {
    creation,
    storageKey,
    refs,
    error,
    setError,
    busy,
    setBusy,
    streaming,
    drafts,
    writable,
    attachments,
  };
}

function useStableControllerActions(inputs: {
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: ReturnType<typeof useNativeConversationDrafts>;
  attachments: ReturnType<typeof useNativeConversationAttachments>;
  actions: ReturnType<typeof useNativeConversationActions>;
  cards: ReturnType<typeof useNativeConversationCards>;
  refs: ConversationSharedRefs;
  reportFollow: ReturnType<typeof useDevProofObserver>;
  needsSubActions: boolean;
}) {
  const ref = useRef(inputs);
  ref.current = inputs;
  const { needsSubActions, actions } = inputs;
  return useMemo(
    () => ({
      creation: ref.current.actions.creationActions,
      resume: {
        get profiles() {
          return ref.current.actions.resumeActions.profiles;
        },
        resume: () => ref.current.actions.resumeActions.resume(),
        implement: (plan: string) => ref.current.actions.resumeActions.implement(plan),
      },
      loadEarlier: () => ref.current.streaming.loadHistory('loadEarlier'),
      loadFromStart: () => ref.current.streaming.loadHistory('loadFromStart'),
      loadStartWindow: () => ref.current.streaming.loadHistory('loadStartWindow'),
      cancelEarlierLoad: () => ref.current.streaming.loadHistory('cancelEarlierLoad'),
      loadOmitted: () => ref.current.streaming.loadHistory('loadOmitted'),
      refresh: () => ref.current.refs.refreshRef.current(),
      retryRun: () => ref.current.streaming.retryRun(),
      send: (...args: Parameters<typeof inputs.actions.send>) => ref.current.actions.send(...args),
      sendVoice: (...args: Parameters<typeof inputs.actions.sendVoice>) =>
        ref.current.actions.sendVoice(...args),
      holdForVoice: () => ref.current.actions.holdForVoice(),
      restoreFromVoice: (...args: Parameters<typeof inputs.actions.restoreFromVoice>) =>
        ref.current.actions.restoreFromVoice(...args),
      addVoiceText: (...args: Parameters<typeof inputs.actions.addVoiceText>) =>
        ref.current.actions.addVoiceText(...args),
      saveVoiceText: () => ref.current.actions.saveVoiceText(),
      dropVoiceCommand: (...args: Parameters<typeof inputs.actions.dropVoiceCommand>) =>
        ref.current.actions.dropVoiceCommand(...args),
      clearHeldDraft: (...args: Parameters<typeof inputs.actions.clearHeldDraft>) =>
        ref.current.actions.clearHeldDraft(...args),
      voiceOutboxKey: () => ref.current.actions.voiceOutboxKey(),
      sendText: (...args: Parameters<typeof inputs.actions.sendText>) =>
        ref.current.actions.sendText(...args),
      submitCard: (...args: Parameters<typeof inputs.cards.submitCard>) =>
        ref.current.cards.submitCard(...args),
      dismissCard: (...args: Parameters<typeof inputs.cards.dismissCard>) =>
        ref.current.cards.dismissCard(...args),
      addAttachment: (...args: Parameters<typeof inputs.attachments.addAttachment>) =>
        ref.current.attachments.addAttachment(...args),
      removeAttachment: (...args: Parameters<typeof inputs.attachments.removeAttachment>) =>
        ref.current.attachments.removeAttachment(...args),
      retryAttachment: (...args: Parameters<typeof inputs.attachments.retryAttachment>) =>
        ref.current.attachments.retryAttachment(...args),
      retry: (commandId: string) => ref.current.actions.retry(commandId),
      dismiss: (commandId: string) => ref.current.actions.dismiss(commandId),
      cancelQueued: (...args: Parameters<typeof inputs.actions.cancelQueued>) =>
        ref.current.actions.cancelQueued(...args),
      editQueued: (...args: Parameters<typeof inputs.actions.editQueued>) =>
        ref.current.actions.editQueued(...args),
      steerAllQueued: (...args: Parameters<typeof inputs.actions.steerAllQueued>) =>
        ref.current.actions.steerAllQueued(...args),
      respond: (...args: Parameters<typeof inputs.actions.respond>) =>
        ref.current.actions.respond(...args),
      reportFollow: (...args: Parameters<typeof inputs.reportFollow>) =>
        ref.current.reportFollow(...args),
      setDraft: (...args: Parameters<typeof inputs.drafts.setDraftAction>) =>
        ref.current.drafts.setDraftAction(...args),
      collapsePaste: (...args: Parameters<typeof inputs.drafts.collapsePaste>) =>
        ref.current.drafts.collapsePaste(...args),
      removePaste: (id: string) => ref.current.drafts.removePaste(id),
      inlinePaste: (id: string) => ref.current.drafts.inlinePaste(id),
      setReply: (...args: Parameters<typeof inputs.drafts.setReply>) =>
        ref.current.drafts.setReply(...args),
      saveDraft: () => ref.current.drafts.saveDraftAction(),
      stop: () => ref.current.actions.stop(),
    }),
    // Only recreate when launcher/resume sub-action objects are actively mounted.
    [
      needsSubActions ? actions.creationActions : null,
      needsSubActions ? actions.resumeActions : null,
    ],
  );
}

export function useNativeConversationController(params: NativeConversationParams) {
  const focused = useSafeIsFocused();
  const conn = useConversationConnection();
  const state = useConversationOrchestration(params, conn, focused);
  const {
    creation,
    storageKey,
    refs,
    error,
    setError,
    busy,
    setBusy,
    streaming,
    drafts,
    writable,
    attachments,
  } = state;
  const assertCurrentControls = (history: 'exact' | 'current' = 'exact') =>
    assertCurrentConversationControls(
      {
        conn,
        live: useConnectionStore.getState(),
        observation: streaming.historyTarget
          ? getResourceCache()?.conversations?.read(streaming.historyTarget)
          : undefined,
        alive: refs.alive.current,
        runId: params.runId,
        streaming,
      },
      history,
    );
  const resume = useNativeSessionResume(
    streaming.session,
    streaming.caughtUp && !streaming.pollError && !busy,
    !params.runId,
    assertCurrentControls,
  );
  const actions = useNativeConversationActions({
    conn,
    storageKey,
    writable,
    streaming,
    drafts,
    attachments,
    creation,
    resume,
    refs,
    assertCurrentControls,
    setBusy,
    setError,
  });
  const cards = useNativeConversationCards({
    client: conn.client,
    worker: Boolean(params.runId),
    streaming,
    sendTextRef: actions.sendTextRef,
    alive: refs.alive,
    reopenCardsRef: refs.reopenCardsRef,
  });
  useNativeSendUpdates();
  const composerStatus = deriveComposerStatus({
    session: streaming.session,
    snapshot: streaming.snapshot,
    events: streaming.transcript.events,
    pending: drafts.pending,
    attachments: attachments.attachments,
    pastes: drafts.pastes,
    draft: drafts.draft,
    writable,
    busy,
  });
  const reportFollow = useDevProofObserver({
    params,
    storageKey,
    focused,
    streaming,
    drafts,
    resume,
    writable,
    canSend: composerStatus.canSend,
    pendingText: composerStatus.pendingText,
    busy,
  });
  const viewModel = buildConversationViewModel({
    params,
    focused,
    heldConnected: conn.heldConnected,
    creation,
    resume,
    streaming,
    drafts,
    attachments,
    cards,
    error,
    busy,
    implementing: actions.implementing,
    writable,
    composerStatus,
  });
  const controllerActions = useStableControllerActions({
    streaming,
    drafts,
    attachments,
    actions,
    cards,
    refs,
    reportFollow,
    needsSubActions: !params.sessionId || resume.viewModel.available,
  });
  const sessionWatches = useNativeSessionWatches(
    conn.client,
    conn.connection === 'connected',
    streaming.session,
  );
  return {
    viewModel,
    actions: controllerActions,
    sessionWatches,
  };
}
