import { type MutableRefObject, useCallback, useEffect, useRef, useState } from 'react';

import { nativeMessageShown } from '@farmslot/protocol/client-cache';
import type {
  ComposerPaste,
  ComposerReplyTarget,
} from '@farmslot/protocol/native-session-models/composer-extras';

import { takeCompanionCopilotDraftEntry } from '../../lib/copilot-ops-dock';
import {
  type ConversationDraftRequest,
  mergeIncomingConversationDraft,
  planIncomingDraftRequest,
  resolveRestoredConversationControls,
  type SavedConversationControls,
} from '../../lib/native-conversation';

import {
  type ConversationSharedRefs,
  type ConversationSnapshot,
  conversationStorage,
  errorMessage,
  type NativeConversationParams,
  type PendingCommand,
  type PersistControlsFn,
} from './native-conversation-controller.types';
import { reconcileSentCommands } from './native-conversation-controller-helpers';
import { nativeSends } from './native-conversation-sends';

interface DraftRefs {
  draftRef: MutableRefObject<string>;
  pendingRef: MutableRefObject<PendingCommand[]>;
  queuedRef: MutableRefObject<PendingCommand[]>;
  responsesRef: MutableRefObject<string[]>;
  pastesRef: MutableRefObject<ComposerPaste[]>;
  replyRef: MutableRefObject<ComposerReplyTarget | undefined>;
  restoredStorageKeyRef: MutableRefObject<string | undefined>;
  deferredDraftRequestRef: MutableRefObject<ConversationDraftRequest | undefined>;
  appliedDraftSeqRef: MutableRefObject<number | undefined>;
}

interface DraftSetters {
  setDraft: (value: string) => void;
  setPending: (value: PendingCommand[]) => void;
  setQueued: (value: PendingCommand[]) => void;
  setResponses: (value: string[]) => void;
  setPastes: (value: ComposerPaste[]) => void;
  setReply: (value: ComposerReplyTarget | undefined) => void;
  setReady: (value: boolean) => void;
  setError: (value: string) => void;
}

function useDraftRestorationEffect(input: {
  storageKey: string;
  routeDraft: string | undefined;
  sessionId: string | undefined;
  authorityEpoch: number;
  persist: PersistControlsFn;
  refs: ConversationSharedRefs;
  draftRefs: DraftRefs;
  setters: DraftSetters;
}) {
  const { storageKey, routeDraft, sessionId, authorityEpoch, persist, refs, draftRefs, setters } =
    input;
  useEffect(() => {
    refs.alive.current = true;
    let restoring = true;
    draftRefs.restoredStorageKeyRef.current = undefined;
    setters.setReady(false);
    setters.setPending([]);
    setters.setQueued([]);
    draftRefs.queuedRef.current = [];
    setters.setResponses([]);
    draftRefs.responsesRef.current = [];
    setters.setPastes([]);
    setters.setReply(undefined);
    setters.setDraft(routeDraft ?? '');
    draftRefs.draftRef.current = routeDraft ?? '';
    void (async () => {
      try {
        const saved = await conversationStorage.read(storageKey);
        if (!refs.alive.current || !restoring) return;
        const parsed = saved
          ? (JSON.parse(saved) as SavedConversationControls<PendingCommand>)
          : undefined;
        // Consume one-shot Ask handoff only when opening a concrete conversation.
        const queuedDraft = sessionId
          ? takeCompanionCopilotDraftEntry(String(authorityEpoch), sessionId)
          : undefined;
        const resolved = resolveRestoredConversationControls({
          saved: parsed,
          routeDraft,
          queuedDraft,
          pendingRequest: draftRefs.deferredDraftRequestRef.current,
          lastAppliedSeq: draftRefs.appliedDraftSeqRef.current,
        });
        draftRefs.deferredDraftRequestRef.current = undefined;
        draftRefs.appliedDraftSeqRef.current = resolved.appliedSeq;
        draftRefs.draftRef.current = resolved.draft;
        setters.setDraft(resolved.draft);
        setters.setPending(resolved.pending);
        draftRefs.queuedRef.current = resolved.queued;
        setters.setQueued(resolved.queued);
        draftRefs.responsesRef.current = resolved.responses;
        setters.setResponses(resolved.responses);
        setters.setPastes(parsed?.pastes ?? []);
        draftRefs.restoredStorageKeyRef.current = storageKey;
        if (resolved.shouldPersist) {
          await persist(resolved.draft, resolved.responses);
          if (!refs.alive.current || !restoring) return;
        }
        setters.setReady(true);
      } catch (cause) {
        if (refs.alive.current && restoring) {
          setters.setError(`Cannot restore conversation controls: ${errorMessage(cause)}`);
        }
      }
    })();
    return () => {
      restoring = false;
      refs.alive.current = false;
      // Flush any debounced draft on unmount/scope change; no mounted UI remains to render an
      // error here, and a subsequent remount's `read()` still waits on and surfaces write failures.
      void conversationStorage.flush(storageKey).catch((cause) => {
        console.warn('[native-conversation] draft flush on unmount failed', cause);
      });
    };
  }, [storageKey, routeDraft, sessionId, authorityEpoch, persist, refs, draftRefs, setters]);
}

function useIncomingDraftRequestEffect(input: {
  draftRequest: ConversationDraftRequest | undefined;
  storageKey: string;
  persist: PersistControlsFn;
  refs: ConversationSharedRefs;
  draftRefs: DraftRefs;
  setDraft: (value: string) => void;
  setError: (value: string) => void;
}) {
  const { draftRequest, storageKey, persist, refs, draftRefs, setDraft, setError } = input;
  useEffect(() => {
    const plan = planIncomingDraftRequest({
      request: draftRequest,
      lastAppliedSeq: draftRefs.appliedDraftSeqRef.current,
      restored: draftRefs.restoredStorageKeyRef.current === storageKey,
    });
    if (plan.action === 'ignore') return;
    const mergedDraft = mergeIncomingConversationDraft(
      draftRefs.draftRef.current,
      plan.request.text,
      plan.request.preserveExisting,
    );
    if (plan.action === 'defer') {
      draftRefs.deferredDraftRequestRef.current = plan.request;
      draftRefs.draftRef.current = mergedDraft;
      setDraft(mergedDraft);
      return;
    }
    draftRefs.deferredDraftRequestRef.current = undefined;
    draftRefs.appliedDraftSeqRef.current = plan.request.seq;
    draftRefs.draftRef.current = mergedDraft;
    setDraft(mergedDraft);
    void persist(mergedDraft, draftRefs.responsesRef.current).catch((cause) => {
      if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
        setError(`Cannot save draft: ${errorMessage(cause)}`);
      }
    });
  }, [draftRequest, persist, storageKey, refs, draftRefs, setDraft, setError]);
}

function usePendingReconciliationEffect(input: {
  caughtUp: boolean;
  snapshot: ConversationSnapshot | undefined;
  ready: boolean;
  busy: boolean;
  storageKey: string;
  persist: PersistControlsFn;
  refs: ConversationSharedRefs;
  draftRefs: DraftRefs;
  setDraft: (value: string) => void;
  setPending: (value: PendingCommand[]) => void;
  setQueued: (value: PendingCommand[]) => void;
  setError: (value: string) => void;
}) {
  const {
    caughtUp,
    snapshot,
    ready,
    busy,
    storageKey,
    persist,
    refs,
    draftRefs,
    setDraft,
    setPending,
    setQueued,
    setError,
  } = input;
  // Reconcile a journal from accepted observations only. Reconnect never dispatches it.
  useEffect(() => {
    if (!caughtUp || !snapshot || !ready) return;
    const next = reconcileSentCommands({
      pending: draftRefs.pendingRef.current,
      queued: draftRefs.queuedRef.current,
      snapshot,
      unsent: (commandId) => nativeSends.unsent(commandId),
      // `busy` runs this again once the send is over.
      sending: refs.mutation.current,
    });
    if (!next) return;
    const left = draftRefs.pendingRef.current.filter((item) => !next.pending.includes(item));
    for (const { commandId } of left) nativeSends.forget(commandId);
    // Settled without a receipt, as when the session moved to a new generation.
    refs.reopenCardsRef.current(
      left.filter(
        ({ commandId }) =>
          !snapshot.commands.some((receipt) => receipt.commandId === commandId) &&
          !nativeMessageShown(snapshot.events, commandId),
      ),
    );
    setPending(next.pending);
    draftRefs.queuedRef.current = next.queued;
    setQueued(next.queued);
    if (next.returned.length) {
      // The reader may be writing the next message already: keep it, after the returned text.
      const typed = draftRefs.draftRef.current;
      const draft = [...next.returned, typed.trim() && typed].filter(Boolean).join('\n\n');
      draftRefs.draftRef.current = draft;
      setDraft(draft);
    }
    void persist(draftRefs.draftRef.current, draftRefs.responsesRef.current).catch((cause) => {
      if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
        setError(errorMessage(cause));
      }
    });
  }, [
    caughtUp,
    snapshot,
    ready,
    busy,
    persist,
    storageKey,
    refs,
    draftRefs,
    setDraft,
    setPending,
    setQueued,
    setError,
  ]);
}

/** The conversation's draft, sent messages and answers, with refs that read their latest value. */
function useDraftState(initialDraft: string, setError: (value: string) => void) {
  const [draft, setDraft] = useState(initialDraft);
  const [pending, setPendingState] = useState<PendingCommand[]>([]);
  const [queued, setQueued] = useState<PendingCommand[]>([]);
  const [responses, setResponses] = useState<string[]>([]);
  const [pastes, setPastesState] = useState<ComposerPaste[]>([]);
  const [reply, setReplyState] = useState<ComposerReplyTarget>();
  const [ready, setReady] = useState(false);

  const draftRef = useRef(draft);
  const pendingRef = useRef(pending);
  const queuedRef = useRef(queued);
  const responsesRef = useRef(responses);
  const pastesRef = useRef(pastes);
  const replyRef = useRef(reply);
  const restoredStorageKeyRef = useRef<string | undefined>(undefined);
  const deferredDraftRequestRef = useRef<ConversationDraftRequest | undefined>(undefined);
  const appliedDraftSeqRef = useRef<number | undefined>(undefined);
  const draftRefs = useRef<DraftRefs>({
    draftRef,
    pendingRef,
    queuedRef,
    responsesRef,
    pastesRef,
    replyRef,
    restoredStorageKeyRef,
    deferredDraftRequestRef,
    appliedDraftSeqRef,
  }).current;
  const setters = useRef<DraftSetters>({
    setDraft,
    setPending: (value) => {
      pendingRef.current = value;
      setPendingState(value);
    },
    setQueued,
    setResponses,
    setPastes: (value) => {
      pastesRef.current = value;
      setPastesState(value);
    },
    setReply: (value) => {
      replyRef.current = value;
      setReplyState(value);
    },
    setReady,
    setError,
  }).current;

  return { draft, pending, queued, responses, pastes, reply, ready, draftRefs, setters };
}

/** `setDraft` also saves, so each change to the pastes is saved with the draft. */
function pasteActions(
  { draftRef, pastesRef }: DraftRefs,
  setPastes: DraftSetters['setPastes'],
  setDraft: (value: string) => void,
) {
  /** Takes a large paste out of the text field: `rest` is what the field keeps. */
  const collapsePaste = (text: string, rest: string) => {
    const id = `paste-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setPastes([...pastesRef.current, { id, text }]);
    setDraft(rest);
  };

  const removePaste = (id: string) => {
    setPastes(pastesRef.current.filter((paste) => paste.id !== id));
    setDraft(draftRef.current);
  };

  const inlinePaste = (id: string) => {
    const paste = pastesRef.current.find((item) => item.id === id);
    if (!paste) return;
    setPastes(pastesRef.current.filter((item) => item !== paste));
    const typed = draftRef.current;
    setDraft(typed && !typed.endsWith('\n') ? `${typed}\n${paste.text}` : typed + paste.text);
  };

  return { collapsePaste, removePaste, inlinePaste };
}

export interface UseNativeConversationDraftsInput {
  params: NativeConversationParams;
  storageKey: string;
  authorityEpoch: number;
  caughtUp: boolean;
  snapshot: ConversationSnapshot | undefined;
  busy: boolean;
  refs: ConversationSharedRefs;
  setError: (value: string) => void;
}

export function useNativeConversationDrafts(input: UseNativeConversationDraftsInput) {
  const { params, storageKey, authorityEpoch, caughtUp, snapshot, busy, refs, setError } = input;
  const { draft, pending, queued, responses, pastes, reply, ready, draftRefs, setters } =
    useDraftState(params.draft ?? '', setError);
  const { draftRef, pendingRef, queuedRef, responsesRef, pastesRef, replyRef } = draftRefs;
  const { setDraft, setPending, setQueued, setResponses, setPastes, setReply } = setters;

  const persist = useCallback<PersistControlsFn>(
    async (text, answered, debounced = false) => {
      const content = JSON.stringify({
        draft: text,
        ...(pendingRef.current.length ? { outbox: pendingRef.current } : {}),
        queued: queuedRef.current,
        responses: answered,
        ...(pastesRef.current.length ? { pastes: pastesRef.current } : {}),
      });
      await (debounced
        ? conversationStorage.writeDebounced(storageKey, content)
        : conversationStorage.write(storageKey, content));
    },
    [storageKey, pendingRef, queuedRef, pastesRef],
  );

  useDraftRestorationEffect({
    storageKey,
    routeDraft: params.draft,
    sessionId: params.sessionId,
    authorityEpoch,
    persist,
    refs,
    draftRefs,
    setters,
  });
  useIncomingDraftRequestEffect({
    draftRequest: params.draftRequest,
    storageKey,
    persist,
    refs,
    draftRefs,
    setDraft,
    setError,
  });
  usePendingReconciliationEffect({
    caughtUp,
    snapshot,
    ready,
    busy,
    storageKey,
    persist,
    refs,
    draftRefs,
    setDraft,
    setPending,
    setQueued,
    setError,
  });

  const restoreOverrideDraft = async (text: string) => {
    if (!text.trim() || refs.currentStorageKey.current !== storageKey) return;
    draftRef.current = text;
    if (refs.alive.current) setDraft(text);
    try {
      await conversationStorage.transition(storageKey, async () => {
        if (refs.currentStorageKey.current !== storageKey) return;
        await persist(text, responsesRef.current);
      });
    } catch (storageFailure) {
      if (refs.alive.current && refs.currentStorageKey.current === storageKey) {
        setError(`Cannot save draft: ${errorMessage(storageFailure)}`);
      }
    }
  };

  const setDraftAction = (value: string) => {
    draftRef.current = value;
    setDraft(value);
    void persist(value, responsesRef.current, true).catch((cause) => {
      if (refs.alive.current) setError(`Cannot save draft: ${errorMessage(cause)}`);
    });
  };

  const saveDraftAction = () =>
    persist(draftRef.current, responsesRef.current).catch((cause) => setError(errorMessage(cause)));

  return {
    draft,
    setDraft,
    draftRef,
    pending,
    setPending,
    pendingRef,
    queued,
    setQueued,
    queuedRef,
    responses,
    setResponses,
    responsesRef,
    pastes,
    setPastes,
    pastesRef,
    reply,
    setReply,
    replyRef,
    ...pasteActions(draftRefs, setPastes, setDraftAction),
    ready,
    persist,
    restoreOverrideDraft,
    setDraftAction,
    saveDraftAction,
  };
}
