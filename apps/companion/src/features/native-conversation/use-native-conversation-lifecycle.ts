import { useEffect, useRef, useState } from 'react';

import { Methods, type NativeSessionInfo, type NativeSessionSendResult } from '@farmslot/protocol';
import { nativeImplementPrompt } from '@farmslot/protocol/client-cache';

import {
  type NativeFollowProof,
  observeNativeConversation as observeNativeConversationProof,
} from '../../farmslot/run-collections-proof';
import type { SavedConversationControls } from '../../lib/native-conversation';
import { nativeConversationStorageKey } from '../../lib/native-conversation-storage';

import type { NativeLaunchOptionsValue } from './components/NativeLaunchOptions';
import {
  type ConversationConnectionContext,
  type ConversationSharedRefs,
  conversationStorage,
  errorMessage,
  type GatewayClient,
  type NativeConversationParams,
  type PendingCommand,
} from './native-conversation-controller.types';
import { createPendingCommand } from './native-conversation-controller-helpers';
import type { useNativeConversationDrafts } from './use-native-conversation-drafts';
import type { useNativeConversationStreaming } from './use-native-conversation-streaming';
import type { useNativeSessionResume } from './use-native-session-resume';
import type { useNativeSessionSetup } from './use-native-session-setup';

/** Sends a message already kept as its conversation's pending one. */
export function deliverCommand(
  client: NonNullable<GatewayClient>,
  command: PendingCommand,
  delivery?: 'steer',
): Promise<NativeSessionSendResult> {
  const { generation: _, attachmentRefs: _refs, origin: _origin, ...request } = command;
  return client.request<NativeSessionSendResult>(
    Methods.NATIVE_SESSION_SEND,
    { ...request, ...(delivery ? { delivery } : {}) },
    30_000,
  );
}

/** What another conversation opens with: a draft carried over, or its first pending message. */
function saveConversationForSession(
  conn: ConversationConnectionContext,
  next: NativeSessionInfo,
  content: SavedConversationControls<PendingCommand>,
): Promise<void> {
  return conversationStorage.write(
    nativeConversationStorageKey({
      profile: conn.profile,
      gatewayUrl: conn.gatewayUrl,
      principalId: conn.principalId,
      node: next.executionNodeId,
      sessionId: next.id,
    }),
    JSON.stringify(content),
  );
}

export function useNativeConversationLifecycle(input: {
  conn: ConversationConnectionContext;
  creation: ReturnType<typeof useNativeSessionSetup>;
  resume: ReturnType<typeof useNativeSessionResume>;
  drafts: Pick<ReturnType<typeof useNativeConversationDrafts>, 'draftRef' | 'pastesRef'>;
  refs: ConversationSharedRefs;
  setError: (value: string) => void;
}) {
  const { conn, creation, resume, drafts, refs, setError } = input;
  const launching = useRef(false);
  /** Implement runs from a session's start until it opens: one at a time. */
  const [implementing, setImplementing] = useState(false);
  const implementingRef = useRef(false);

  const deliverFirstMessage = async (next: NativeSessionInfo, text: string) => {
    const command = createPendingCommand(
      { sessionId: next.id, executionNodeId: next.executionNodeId },
      next.generation,
      text,
    );
    try {
      await saveConversationForSession(conn, next, { draft: '', pending: command, responses: [] });
    } catch (cause) {
      setError(
        `The session started, but its first message could not be saved: ${errorMessage(cause)}. Open it from the session list.`,
      );
      return false;
    }
    try {
      await deliverCommand(conn.client!, command);
    } catch (cause) {
      // The pending command keeps its id when the conversation reconciles uncertain delivery.
      setError(`First-message delivery is unconfirmed: ${errorMessage(cause)}`);
    }
    return true;
  };

  const creationActions = {
    ...creation.actions,
    create: async (prompt: string, options: NativeLaunchOptionsValue) => {
      if (!prompt.trim() || launching.current || !conn.client) return;
      launching.current = true;
      try {
        const generation = conn.client.connectionGeneration;
        const next = await creation.actions.create(options);
        if (!next || !refs.alive.current || conn.client.connectionGeneration !== generation) return;
        if (!(await deliverFirstMessage(next, prompt.trim()))) return;
        return refs.alive.current && conn.client.connectionGeneration === generation
          ? next
          : undefined;
      } finally {
        launching.current = false;
      }
    },
  };

  const resumeActions = {
    profiles: resume.actions.profiles,
    resume: async () => {
      const generation = conn.client?.connectionGeneration;
      const next = await resume.actions.resume();
      if (!next || !refs.alive.current || conn.client?.connectionGeneration !== generation) return;
      try {
        await saveConversationForSession(conn, next, {
          draft: drafts.draftRef.current,
          pastes: drafts.pastesRef.current,
          responses: [],
        });
        if (refs.alive.current && conn.client?.connectionGeneration === generation) return next;
      } catch (cause) {
        if (refs.alive.current) {
          setError(
            `Conversation resumed, but the draft could not be saved: ${errorMessage(cause)}. Open it from the session list.`,
          );
        }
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
        const generation = conn.client?.connectionGeneration;
        const next = await resume.actions.implement();
        if (!next || !refs.alive.current || conn.client?.connectionGeneration !== generation)
          return;
        if (!(await deliverFirstMessage(next, nativeImplementPrompt(plan)))) return;
        // A reader who left this screen meanwhile is not taken to the new conversation.
        return refs.alive.current ? next : undefined;
      } finally {
        implementingRef.current = false;
        if (refs.alive.current) setImplementing(false);
      }
    },
  };

  return { implementing, creationActions, resumeActions };
}

export function useDevProofObserver(input: {
  params: NativeConversationParams;
  storageKey: string;
  focused: boolean;
  streaming: ReturnType<typeof useNativeConversationStreaming>;
  drafts: ReturnType<typeof useNativeConversationDrafts>;
  resume: ReturnType<typeof useNativeSessionResume>;
  writable: boolean;
  canSend: boolean;
  pendingText: string | undefined;
  busy: boolean;
}) {
  /** Reported by the screen, which owns scrolling; read only by the dev proof frame. */
  const followProof = useRef<NativeFollowProof | undefined>(undefined);
  const { params, storageKey, focused, streaming, drafts, resume, writable, canSend, pendingText } =
    input;
  const proofSnapshot = {
    focused,
    observation: streaming.runObservation,
    selection: streaming.selection,
    worker: streaming.worker,
    session: streaming.session,
    timeline: streaming.entries,
    cursor: streaming.transcript.cursor,
    eventCount: streaming.transcript.events.length,
    pageReadCount: streaming.snapshot?.historyRead?.pageReadCount ?? 0,
    pageAfters: streaming.snapshot?.historyRead?.pageAfters ?? [],
    historyObservation: streaming.historyObservation,
    historyQuery: streaming.historyQuery,
    commands: streaming.snapshot?.commands ?? [],
    draft: drafts.draft,
    pendingCommandId: drafts.pending?.commandId,
    pendingText,
    responses: drafts.responses,
    ready: drafts.ready,
    caughtUp: streaming.caughtUp,
    writable,
    canSend,
    resumeAvailable: resume.viewModel.available,
    resumeReady: resume.viewModel.ready,
    busy: input.busy,
  };
  const proof = useRef(proofSnapshot);
  proof.current = proofSnapshot;
  useEffect(() => {
    if (__DEV__ && (params.runId || params.sessionId)) {
      return observeNativeConversationProof((params.runId || params.sessionId)!, () => ({
        ...proof.current,
        follow: followProof.current,
      }));
    }
  }, [params.runId, params.sessionId, storageKey]);
  return (follow: NativeFollowProof) => {
    followProof.current = follow;
  };
}
