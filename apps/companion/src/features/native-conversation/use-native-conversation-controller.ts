import { useMemo, useRef, useState } from 'react';

import type { NativeFollowProof } from '../../farmslot/run-collections-proof';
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
  resolveConversationNode,
} from './native-conversation-controller-helpers';
import { buildConversationViewModel, deriveComposerStatus } from './native-conversation-view-model';
import { useNativeConversationActions } from './use-native-conversation-actions';
import { useNativeConversationAttachments } from './use-native-conversation-attachments';
import { useNativeConversationCards } from './use-native-conversation-cards';
import { useNativeConversationDrafts } from './use-native-conversation-drafts';
import { useDevProofObserver } from './use-native-conversation-lifecycle';
import { useNativeConversationStreaming } from './use-native-conversation-streaming';
import { useNativeSessionResume } from './use-native-session-resume';
import { useNativeSessionSetup } from './use-native-session-setup';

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
  const refs = useRef<ConversationSharedRefs>({
    alive,
    mutation,
    currentStorageKey,
    refreshRef,
  }).current;
  return { creation, node, storageKey, refs };
}

function assembleControllerActions(input: {
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: ReturnType<typeof useNativeConversationDrafts>;
  attachments: ReturnType<typeof useNativeConversationAttachments>;
  actions: ReturnType<typeof useNativeConversationActions>;
  cards: ReturnType<typeof useNativeConversationCards>;
  refs: ConversationSharedRefs;
  reportFollow: (follow: NativeFollowProof) => void;
}) {
  const { streaming, drafts, attachments, actions, cards, refs, reportFollow } = input;
  return {
    creation: actions.creationActions,
    resume: actions.resumeActions,
    readSaved: streaming.readSaved,
    dismissSaved: streaming.dismissSaved,
    refresh: () => refs.refreshRef.current(),
    retryRun: streaming.retryRun,
    send: actions.send,
    sendText: actions.sendText,
    submitCard: cards.submitCard,
    dismissCard: cards.dismissCard,
    addAttachment: attachments.addAttachment,
    removeAttachment: attachments.removeAttachment,
    retryAttachment: attachments.retryAttachment,
    retry: actions.retry,
    edit: actions.edit,
    cancelQueued: actions.cancelQueued,
    editQueued: actions.editQueued,
    steerAllQueued: actions.steerAllQueued,
    respond: actions.respond,
    reportFollow,
    setDraft: drafts.setDraftAction,
    saveDraft: drafts.saveDraftAction,
    stop: actions.stop,
  };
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
    refs,
    setError,
  });
  const writable = nativeConversationWritable({
    allowed: streaming.allowed,
    ready: drafts.ready,
    connected: conn.heldConnected,
    history: streaming.historyObservation,
    snapshot: streaming.snapshot,
    run: params.runId ? streaming.runObservation : undefined,
    workerControl: !!streaming.workerControl,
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
    session: streaming.session,
    snapshot: streaming.snapshot,
    events: streaming.transcript.events,
    historyTargetRef: streaming.historyTargetRef,
    latestCommandsRef: streaming.latestCommandsRef,
    latestEventsRef: streaming.latestEventsRef,
    sendTextRef: actions.sendTextRef,
    alive: refs.alive,
  });
  const composerStatus = deriveComposerStatus({
    session: streaming.session,
    snapshot: streaming.snapshot,
    events: streaming.transcript.events,
    pending: drafts.pending,
    attachments: attachments.attachments,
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
  return {
    viewModel,
    actions: assembleControllerActions({
      streaming,
      drafts,
      attachments,
      actions,
      cards,
      refs,
      reportFollow,
    }),
  };
}
