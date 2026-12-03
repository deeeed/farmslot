/** @jsxRuntime automatic @jsxImportSource react */
// The pragma must stay single-line: tsx resolves tsconfig from the invocation
// cwd, so it pins the automatic JSX runtime.
// chat-app.tsx — Interactive Ink TUI for Farmslot Native Sessions (ADR-074).
// Backed by createNativeConversationCache + native.conversation.subscribe.
// Detaching (`Ctrl+C` or `/detach`) closes only this client; the gateway session keeps running.

import { randomUUID } from 'node:crypto';

import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { type JSX, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type CopilotRuntimeSession,
  type CopilotRuntimeUpdatedPayload,
  type CopilotStartResult,
  type EventFrame,
  Events,
  Methods,
  type NativeSessionDeltaPayload,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionRenameResult,
  type NativeSessionSendResult,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';
import {
  createNativeConversationCache,
  type NativeContextFillMetrics,
  type NativeConversationSnapshot,
  type ResourceCacheConnection,
} from '@farmslot/protocol/client-cache';

import { fetchCopilotRuntime } from '../commands/chat.js';
import {
  canStartCopilotRuntime,
  copilotEffectiveRunnerModel,
  describeSendReceipt,
  formatCopilotStartError,
  isActiveNativeSession,
  isCopilotRuntimeReady,
  matchesCopilotNativeSession,
} from '../commands/chat-model.js';
import type { GatewayConnection } from '../gateway-client.js';

import {
  buildChatHeaderViewModel,
  buildChatPickerEntries,
  buildChatTranscriptRows,
  type ChatDisplayMode,
  cycleChatDisplayMode,
  parseChatComposerInput,
  parseQuestionAnswerInput,
  wrapTranscriptRows,
} from './chat-view-model.js';

export interface ChatAppProps {
  connection: GatewayConnection;
  gatewayUrl: string;
  initialSession?: NativeSessionInfo;
  sessions?: NativeSessionInfo[];
  /** Gateway Co-Pilot runtime snapshot, when exposed by the gateway. */
  copilot?: CopilotRuntimeSession;
  /** Open directly into the Co-Pilot view even when stopped (e.g. `farmslot chat copilot`). */
  initialFocusCopilot?: boolean;
  /** Optional execution node scope preserved across picker refreshes. */
  executionNodeId?: string;
  /** Optional slot filter preserved across picker refreshes when opened from a fleet slot. */
  slotFilter?: string;
  slotBySessionKey?: ReadonlyMap<string, string>;
  /** When embedded inside `farmslot tui`, detaching returns to the parent shell instead of exiting. */
  onDetach?: () => void;
}

const HELP_LINE =
  'Commands: /quiet /standard /verbose · /steer <msg> · /stop · /start · /rename <name|--clear> · /approval-mode ask|bypass · /sessions · /detach';

export function ChatApp({
  connection,
  gatewayUrl,
  initialSession,
  sessions: initialSessions = [],
  copilot: initialCopilot,
  initialFocusCopilot = false,
  executionNodeId,
  slotFilter,
  slotBySessionKey,
  onDetach,
}: ChatAppProps): JSX.Element {
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [sessions, setSessions] = useState<NativeSessionInfo[]>(initialSessions);
  const [copilotState, setCopilotState] = useState<CopilotRuntimeSession | undefined>(
    initialCopilot,
  );
  const [selectedSession, setSelectedSession] = useState<NativeSessionInfo | undefined>(
    initialSession,
  );
  const [focusedStoppedCopilot, setFocusedStoppedCopilot] = useState<boolean>(
    Boolean(initialFocusCopilot && initialCopilot),
  );
  const [pickerCursor, setPickerCursor] = useState(0);
  const [snapshot, setSnapshot] = useState<NativeConversationSnapshot | undefined>(undefined);
  const [displayMode, setDisplayMode] = useState<ChatDisplayMode>('standard');
  const [draft, setDraft] = useState('');
  // Bind each in-progress draft to the mode/request it started in so cross-client updates
  // cannot silently turn a question answer into a chat prompt or vice versa.
  const [draftTarget, setDraftTarget] = useState<
    { kind: 'chat' } | { kind: 'question'; requestId: string; stepIndex: number } | null
  >(null);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Multi-question answer collection state keyed by the current request id.
  const [questionState, setQuestionState] = useState<{
    requestId: string;
    stepIndex: number;
    answers: Record<string, string[]>;
  } | null>(null);

  const retainedContextFill = useRef<{ key: string; metrics: NativeContextFillMetrics } | null>(
    null,
  );
  // Incremented whenever the operator switches sessions or returns to the picker so an
  // in-flight `copilot.start` or remote runtime update never hijacks another conversation.
  const navEpochRef = useRef(0);
  const detach = useCallback(() => {
    navEpochRef.current += 1;
    if (onDetach) onDetach();
    else exit();
  }, [exit, onDetach]);

  const pickerEntries = useMemo(
    () =>
      buildChatPickerEntries(sessions, {
        executionNodeId,
        slotFilter,
        slotBySessionKey,
        copilot: copilotState,
      }),
    [sessions, executionNodeId, slotFilter, slotBySessionKey, copilotState],
  );

  useEffect(() => {
    setPickerCursor((current) => Math.min(current, Math.max(0, pickerEntries.length - 1)));
  }, [pickerEntries.length]);

  const refreshSessions = useCallback(async () => {
    try {
      const [result, latestCopilot] = await Promise.all([
        connection.call<NativeSessionListResult>(
          Methods.NATIVE_SESSION_LIST,
          executionNodeId ? { executionNodeId } : {},
        ),
        fetchCopilotRuntime(connection),
      ]);
      setSessions(result.sessions);
      if (latestCopilot !== undefined) {
        setCopilotState(latestCopilot);
      }
    } catch (err) {
      setNotice(`list failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [connection, executionNodeId]);

  useEffect(() => {
    if (!selectedSession && !focusedStoppedCopilot && sessions.length === 0 && !copilotState) {
      void refreshSessions();
    }
  }, [selectedSession, focusedStoppedCopilot, sessions.length, copilotState, refreshSessions]);

  const viewingCopilotRef = useRef(false);
  const selectedSessionRef = useRef<NativeSessionInfo | undefined>(selectedSession);
  selectedSessionRef.current = selectedSession;

  // Keep Co-Pilot runtime state in sync with live gateway lifecycle updates (e.g. stopped/started
  // by another client while this TUI is attached or in the picker), reconciling the backing
  // native session whenever Co-Pilot restarts with a fresh UUID.
  useEffect(() => {
    return connection.onEvent((frame: EventFrame) => {
      if (frame.event !== Events.COPILOT_RUNTIME_UPDATED) return;
      const next = (frame.payload as CopilotRuntimeUpdatedPayload | undefined)?.session;
      if (!next) return;
      const wasViewingCopilot = viewingCopilotRef.current;
      const prevSelected = selectedSessionRef.current;
      const eventEpoch = navEpochRef.current;
      setCopilotState(next);
      const nextSessionId = next.nativeSession?.sessionId;
      const identityChanged = Boolean(
        nextSessionId && (!prevSelected || prevSelected.id !== nextSessionId),
      );
      if (wasViewingCopilot && !isCopilotRuntimeReady(next)) {
        // Keep the Co-Pilot view anchored even if its nativeSession UUID changes while stopped.
        setFocusedStoppedCopilot(true);
      }
      if (!nextSessionId) return;
      if (!identityChanged && isCopilotRuntimeReady(next)) return;
      void (async () => {
        try {
          const result = await connection.call<NativeSessionListResult>(
            Methods.NATIVE_SESSION_LIST,
            executionNodeId ? { executionNodeId } : {},
          );
          setSessions(result.sessions);
          const matched = result.sessions.find((s) => matchesCopilotNativeSession(s, next));
          if (
            wasViewingCopilot &&
            matched &&
            isCopilotRuntimeReady(next) &&
            isActiveNativeSession(matched) &&
            navEpochRef.current === eventEpoch
          ) {
            setSnapshot(undefined);
            setFocusedStoppedCopilot(false);
            setSelectedSession(matched);
            setScrollOffset(0);
            setNotice('Co-Pilot restarted on a new session');
          }
        } catch {
          // Best-effort inventory reconciliation; operator can press r or /sessions to retry.
        }
      })();
    });
  }, [connection, executionNodeId]);

  const startCopilot = useCallback(async () => {
    if (busy) return;
    const currentSession =
      snapshot &&
      selectedSession &&
      snapshot.session.id === selectedSession.id &&
      snapshot.session.executionNodeId === selectedSession.executionNodeId
        ? snapshot.session
        : selectedSession;
    const backingClosed = Boolean(currentSession && !isActiveNativeSession(currentSession));
    if (copilotState && !canStartCopilotRuntime(copilotState) && !backingClosed) {
      setNotice(
        copilotState.terminalReason
          ? `cannot start Co-Pilot (${copilotState.status}): ${copilotState.terminalReason}`
          : `Co-Pilot is ${copilotState.status}; cannot start right now`,
      );
      return;
    }
    const startEpoch = navEpochRef.current;
    setBusy(true);
    setNotice('starting Co-Pilot…');
    try {
      const result = await connection.call<CopilotStartResult>(Methods.COPILOT_START, {});
      setCopilotState(result.session);
      if (!result.nativeSession) {
        if (navEpochRef.current === startEpoch) {
          setNotice(
            result.session.terminalReason ??
              `Co-Pilot is ${result.session.status}; no active native session returned`,
          );
        }
        return;
      }
      const started = result.nativeSession;
      setSessions((prev) => [
        started,
        ...prev.filter(
          (s) => !(s.id === started.id && s.executionNodeId === started.executionNodeId),
        ),
      ]);
      // Only auto-attach if the operator did not navigate to another session while starting.
      if (navEpochRef.current === startEpoch) {
        setSnapshot(undefined);
        setDraft('');
        setDraftTarget(null);
        setFocusedStoppedCopilot(false);
        setSelectedSession(started);
        setScrollOffset(0);
        const effective = copilotEffectiveRunnerModel(result.session);
        const modelLabel = effective.model
          ? `${effective.runner}/${effective.model}`
          : effective.runner;
        setNotice(`started Co-Pilot (${modelLabel}, ${result.session.safetyTier})`);
      }
    } catch (err) {
      if (navEpochRef.current === startEpoch) {
        const formatted = formatCopilotStartError(err, copilotState);
        const userAction = (formatted as { userAction?: string }).userAction;
        setNotice(userAction ? `${formatted.message} — ${userAction}` : formatted.message);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, connection, copilotState, selectedSession, snapshot]);

  // Subscribe to the selected session through the shared client-cache reducer.
  useEffect(() => {
    setSnapshot(undefined);
    if (!selectedSession) {
      return;
    }
    const target = {
      sessionId: selectedSession.id,
      executionNodeId: selectedSession.executionNodeId,
    };
    let onDelta: ((payload: NativeSessionDeltaPayload) => void) | undefined;
    let state: ResourceCacheConnection = {
      id: 1,
      connected: true,
      authMode: 'token',
      scope: { gatewayUrl },
      capabilities: {
        httpBearerAuth: true,
        voiceInstructionFormatting: true,
        conversationStreaming: 1,
      },
    };
    const closing = new Set<Promise<unknown>>();
    const controller = createNativeConversationCache(
      {
        subscribe(subTarget) {
          return connection.call<NativeSessionSubscribeResult>(
            Methods.NATIVE_SESSION_SUBSCRIBE,
            subTarget,
          );
        },
        unsubscribe(subscriptionId) {
          if (!state.connected) return Promise.resolve();
          const pending = connection.call(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId });
          closing.add(pending);
          void pending.then(
            () => closing.delete(pending),
            () => closing.delete(pending),
          );
          return pending;
        },
        onDelta(listener) {
          onDelta = listener;
          return () => {
            onDelta = undefined;
          };
        },
      },
      { load: async () => undefined, save: async () => undefined, forget: async () => undefined },
      () => state,
    );
    const stopEvent = connection.onEvent((frame: EventFrame) => {
      if (frame.event !== Events.NATIVE_SESSION_DELTA) return;
      onDelta?.(frame.payload as NativeSessionDeltaPayload);
    });
    const stopClose = connection.onClose(() => {
      state = { ...state, connected: false };
      controller.connectionChanged(false);
      setNotice('gateway connection closed');
    });
    const stopObserve = controller.api.observe(target, (observation) => {
      if (observation.data) {
        setSnapshot(observation.data);
        setSelectedSession((prev) =>
          prev && prev.id === observation.data!.session.id ? observation.data!.session : prev,
        );
      } else if (observation.error) {
        setNotice(`stream error: ${observation.error.message}`);
      }
    });
    controller.connectionChanged(false);

    return () => {
      stopObserve();
      stopEvent();
      stopClose();
      void Promise.allSettled([...closing]).finally(() => {
        void controller.dispose(false);
      });
    };
  }, [connection, gatewayUrl, selectedSession?.id, selectedSession?.executionNodeId]);

  // Only read snapshot data when it belongs to the currently selected session so switching
  // sessions (e.g. Co-Pilot starting with a fresh UUID) never sends or renders stale state.
  const matchingSnapshot =
    snapshot &&
    selectedSession &&
    snapshot.session.id === selectedSession.id &&
    snapshot.session.executionNodeId === selectedSession.executionNodeId
      ? snapshot
      : undefined;
  const liveSession = matchingSnapshot?.session ?? selectedSession;
  const events: readonly NativeSessionEvent[] = matchingSnapshot?.events ?? [];
  const pendingRequests: readonly NativeSessionEvent[] = matchingSnapshot?.pendingRequests ?? [];
  const activeRequest = pendingRequests[0];

  const isViewingCopilot = Boolean(
    copilotState &&
    (focusedStoppedCopilot ||
      (liveSession && matchesCopilotNativeSession(liveSession, copilotState))),
  );
  viewingCopilotRef.current = isViewingCopilot;
  const isStoppedCopilotView = Boolean(
    isViewingCopilot &&
    copilotState &&
    (!isCopilotRuntimeReady(copilotState) || !liveSession || !isActiveNativeSession(liveSession)),
  );
  const effectiveCopilotDisplayStatus = copilotState
    ? copilotState.status === 'running' && liveSession && !isActiveNativeSession(liveSession)
      ? 'stopped'
      : copilotState.status
    : 'stopped';
  const canStartStoppedCopilot = Boolean(
    copilotState &&
    (canStartCopilotRuntime(copilotState) || (liveSession && !isActiveNativeSession(liveSession))),
  );
  const inPickerMode = !liveSession && !focusedStoppedCopilot;

  // Reset collected multi-question answers whenever the active blocking request changes.
  const activeRequestId = activeRequest?.request?.id;
  useEffect(() => {
    if (!activeRequestId || activeRequest?.type !== 'question.requested') {
      setQuestionState(null);
      return;
    }
    setQuestionState((prev) =>
      prev && prev.requestId === activeRequestId
        ? prev
        : { requestId: activeRequestId, stepIndex: 0, answers: {} },
    );
  }, [activeRequestId, activeRequest?.type]);

  const sessionKey = liveSession ? `${liveSession.executionNodeId}:${liveSession.id}` : '';
  const slotId = sessionKey ? slotBySessionKey?.get(sessionKey) : undefined;

  const header = useMemo(() => {
    if (!liveSession) return null;
    const retained =
      retainedContextFill.current?.key === sessionKey ? retainedContextFill.current.metrics : null;
    const vm = buildChatHeaderViewModel(liveSession, events, {
      displayMode,
      slotId,
      retainedContextFill: retained,
      isCopilot: isViewingCopilot,
      copilotStatus: isViewingCopilot ? copilotState?.status : undefined,
    });
    if (vm.contextFill) {
      retainedContextFill.current = { key: sessionKey, metrics: vm.contextFill };
    }
    return vm;
  }, [
    liveSession,
    events,
    displayMode,
    slotId,
    sessionKey,
    isViewingCopilot,
    copilotState?.status,
  ]);

  const transcriptRows = useMemo(
    () => buildChatTranscriptRows(events, displayMode, liveSession?.runner ?? 'assistant'),
    [events, displayMode, liveSession?.runner],
  );

  const termRows = stdout?.rows ?? 32;
  const termCols = Math.max(20, (stdout?.columns ?? 80) - 2);
  const wrappedRows = useMemo(
    () => wrapTranscriptRows(transcriptRows, termCols),
    [transcriptRows, termCols],
  );
  const blockingReserve = (activeRequest ? 7 : 0) + (isStoppedCopilotView ? 6 : 0);
  const transcriptHeight = Math.max(4, termRows - 7 - blockingReserve);
  const maxScroll = Math.max(0, wrappedRows.length - transcriptHeight);
  const clampedScroll = Math.min(scrollOffset, maxScroll);
  const visibleEnd = wrappedRows.length - clampedScroll;
  const visibleStart = Math.max(0, visibleEnd - transcriptHeight);
  const visibleRows = wrappedRows.slice(visibleStart, visibleEnd);

  const sendApprovalDecision = useCallback(
    async (requestId: string, decision: 'approve' | 'deny') => {
      if (!liveSession) return;
      setBusy(true);
      try {
        await connection.call(Methods.NATIVE_SESSION_RESPOND, {
          sessionId: liveSession.id,
          executionNodeId: liveSession.executionNodeId,
          requestId,
          decision,
        });
        setNotice(decision === 'approve' ? 'approved request' : 'rejected request');
      } catch (err) {
        setNotice(`respond failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusy(false);
      }
    },
    [connection, liveSession],
  );

  const submitQuestionAnswer = useCallback(
    async (requestEvent: NativeSessionEvent, answerText: string) => {
      if (!liveSession || !requestEvent.request) return;
      const questions = requestEvent.request.questions ?? [];
      if (questions.length === 0) {
        setNotice('question request has no answerable questions');
        return;
      }
      const currentState =
        questionState && questionState.requestId === requestEvent.request.id
          ? questionState
          : { requestId: requestEvent.request.id, stepIndex: 0, answers: {} };
      const currentQuestion = questions[currentState.stepIndex];
      if (!currentQuestion) return;

      const parsed = parseQuestionAnswerInput(currentQuestion, answerText);
      if (!parsed.ok) {
        setNotice(parsed.error);
        return;
      }

      const nextAnswers: Record<string, string[]> = {
        ...currentState.answers,
        [currentQuestion.id]: parsed.values,
      };
      setDraft('');
      setDraftTarget(null);

      const nextStep = currentState.stepIndex + 1;
      if (nextStep < questions.length) {
        setQuestionState({
          requestId: requestEvent.request.id,
          stepIndex: nextStep,
          answers: nextAnswers,
        });
        setNotice(`recorded Q${nextStep}/${questions.length}; answer Q${nextStep + 1} next`);
        return;
      }

      // Final validation: ensure every question in the request has a non-empty answer array.
      const missing = questions.find((q) => !nextAnswers[q.id]?.length);
      if (missing) {
        setNotice(`missing answer for question "${missing.prompt}"`);
        return;
      }

      setBusy(true);
      try {
        await connection.call(Methods.NATIVE_SESSION_RESPOND, {
          sessionId: liveSession.id,
          executionNodeId: liveSession.executionNodeId,
          requestId: requestEvent.request.id,
          answers: nextAnswers,
        });
        setQuestionState(null);
        setNotice(
          questions.length > 1
            ? `submitted ${questions.length} answers`
            : `answered: ${parsed.values.join(', ')}`,
        );
      } catch (err) {
        setNotice(`answer failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusy(false);
      }
    },
    [connection, liveSession, questionState],
  );

  const interruptTurn = useCallback(async () => {
    if (!liveSession) return;
    if (!['running', 'waiting'].includes(liveSession.state)) {
      setNotice('no active turn to stop');
      return;
    }
    setBusy(true);
    try {
      await connection.call(Methods.NATIVE_SESSION_INTERRUPT, {
        sessionId: liveSession.id,
        executionNodeId: liveSession.executionNodeId,
      });
      setNotice('interrupt requested');
    } catch (err) {
      setNotice(`stop failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [connection, liveSession]);

  const submitComposer = useCallback(
    async (raw: string) => {
      if (!liveSession && !focusedStoppedCopilot) return;
      const trimmed = raw.trim();
      const isSlash = trimmed.startsWith('/');
      const currentQuestionId =
        activeRequest?.type === 'question.requested' ? activeRequest.request?.id : undefined;
      const currentQuestionStep =
        questionState && questionState.requestId === currentQuestionId
          ? questionState.stepIndex
          : 0;

      // Guard against cross-client mode transitions while a non-slash draft was being typed.
      if (!isSlash && draftTarget) {
        if (
          draftTarget.kind === 'question' &&
          (currentQuestionId !== draftTarget.requestId ||
            currentQuestionStep !== draftTarget.stepIndex)
        ) {
          setNotice(
            'question already changed or resolved; press Esc to clear draft or Enter again to send as chat',
          );
          setDraftTarget({ kind: 'chat' });
          return;
        }
        if (draftTarget.kind === 'chat' && currentQuestionId) {
          setNotice(
            'a question arrived while drafting; press Esc to clear draft or Enter again to submit as answer',
          );
          setDraftTarget({
            kind: 'question',
            requestId: currentQuestionId,
            stepIndex: currentQuestionStep,
          });
          return;
        }
      }

      if (activeRequest?.type === 'question.requested' && trimmed && !isSlash) {
        await submitQuestionAnswer(activeRequest, raw);
        return;
      }
      const action = parseChatComposerInput(raw);
      setDraft('');
      setDraftTarget(null);
      switch (action.kind) {
        case 'error':
          setNotice(action.message);
          return;
        case 'help':
          setNotice(HELP_LINE);
          return;
        case 'detach':
          detach();
          return;
        case 'sessions':
          navEpochRef.current += 1;
          setSelectedSession(undefined);
          setFocusedStoppedCopilot(false);
          setSnapshot(undefined);
          setScrollOffset(0);
          void refreshSessions();
          return;
        case 'display-mode':
          setDisplayMode(action.mode);
          setNotice(`display mode: ${action.mode}`);
          return;
        case 'start-copilot':
          if (!isViewingCopilot || !copilotState) {
            setNotice('/start is only available for Co-Pilot sessions');
            return;
          }
          if (!isStoppedCopilotView) {
            setNotice('Co-Pilot is already running');
            return;
          }
          await startCopilot();
          return;
        case 'approval-mode':
          if (!liveSession || isStoppedCopilotView) {
            setNotice('start Co-Pilot before changing approval mode');
            return;
          }
          if (liveSession.state !== 'idle' || pendingRequests.length > 0) {
            setNotice(
              'wait for an idle session with no pending requests before changing approval mode',
            );
            return;
          }
          setBusy(true);
          try {
            const updated = await connection.call<{ session: NativeSessionInfo }>(
              Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
              {
                sessionId: liveSession.id,
                executionNodeId: liveSession.executionNodeId,
                approvalMode: action.approvalMode,
              },
            );
            setSelectedSession(updated.session);
            setNotice(`session approval mode set to ${action.approvalMode}`);
          } catch (err) {
            setNotice(`approval mode failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            setBusy(false);
          }
          return;
        case 'stop':
          await interruptTurn();
          return;
        case 'rename':
          if (!liveSession) {
            setNotice('start Co-Pilot before renaming its backing session');
            return;
          }
          setBusy(true);
          try {
            const renamed = await connection.call<NativeSessionRenameResult>(
              Methods.NATIVE_SESSION_RENAME,
              {
                sessionId: liveSession.id,
                executionNodeId: liveSession.executionNodeId,
                name: action.name,
              },
            );
            setSelectedSession(renamed.session);
            setNotice(
              renamed.session.name
                ? `renamed session to ${renamed.session.name}`
                : 'cleared custom session name',
            );
          } catch (err) {
            setNotice(`rename failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            setBusy(false);
          }
          return;
        case 'steer':
        case 'send': {
          if (isStoppedCopilotView || !liveSession) {
            setNotice(
              `Co-Pilot is ${effectiveCopilotDisplayStatus}. Run /start to start Co-Pilot before sending.`,
            );
            return;
          }
          setBusy(true);
          try {
            const commandId = randomUUID();
            const receipt = await connection.call<NativeSessionSendResult>(
              Methods.NATIVE_SESSION_SEND,
              {
                sessionId: liveSession.id,
                executionNodeId: liveSession.executionNodeId,
                commandId,
                text: action.text,
                ...(action.kind === 'steer' ? { delivery: 'steer' } : {}),
              },
            );
            setScrollOffset(0);
            setNotice(describeSendReceipt(receipt));
          } catch (err) {
            setNotice(`send failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            setBusy(false);
          }
        }
      }
    },
    [
      activeRequest,
      connection,
      copilotState,
      detach,
      draftTarget,
      effectiveCopilotDisplayStatus,
      focusedStoppedCopilot,
      interruptTurn,
      isStoppedCopilotView,
      isViewingCopilot,
      liveSession,
      pendingRequests.length,
      questionState,
      refreshSessions,
      startCopilot,
      submitQuestionAnswer,
    ],
  );

  useInput((input, key) => {
    // Ctrl+C detaches cleanly WITHOUT terminating the gateway session.
    if (key.ctrl && input === 'c') {
      detach();
      return;
    }

    // Session picker mode
    if (inPickerMode) {
      if (input === 'q' || key.escape) {
        detach();
        return;
      }
      if (input === 'r') {
        void refreshSessions();
        return;
      }
      if (key.downArrow) {
        setPickerCursor((c) => Math.min(c + 1, Math.max(0, pickerEntries.length - 1)));
        return;
      }
      if (key.upArrow) {
        setPickerCursor((c) => Math.max(0, c - 1));
        return;
      }
      const entry = pickerEntries[pickerCursor];
      if (input === 's' && entry?.isCopilot && entry.canStartCopilot && !busy) {
        void startCopilot();
        return;
      }
      if (key.return && entry) {
        navEpochRef.current += 1;
        setSnapshot(undefined);
        if (entry.isCopilot && !entry.isActive) {
          setFocusedStoppedCopilot(true);
          setSelectedSession(entry.session);
          setScrollOffset(0);
          setNotice('');
        } else if (entry.session) {
          setFocusedStoppedCopilot(false);
          setSelectedSession(entry.session);
          setScrollOffset(0);
          setNotice('');
        }
      }
      return;
    }

    // Ctrl+O cycles Quiet / Standard / Verbose display mode.
    if (key.ctrl && input === 'o') {
      setDisplayMode((prev) => {
        const next = cycleChatDisplayMode(prev);
        setNotice(`display mode: ${next}`);
        return next;
      });
      return;
    }

    // Esc interrupts a running turn (or clears draft if idle).
    if (key.escape) {
      if (liveSession && ['running', 'waiting'].includes(liveSession.state)) {
        void interruptTurn();
      } else if (draft) {
        setDraft('');
        setDraftTarget(null);
      }
      return;
    }

    // Inline approval prompt hotkeys when composer is empty (strictly one-off approve/deny).
    if (activeRequest?.type === 'approval.requested' && activeRequest.request && !draft && !busy) {
      const lower = input.toLowerCase();
      if (lower === 'y') {
        void sendApprovalDecision(activeRequest.request.id, 'approve');
        return;
      }
      if (lower === 'n') {
        void sendApprovalDecision(activeRequest.request.id, 'deny');
        return;
      }
    }

    // Scroll controls
    if (key.pageUp || (key.upArrow && !draft)) {
      setScrollOffset((prev) => Math.min(maxScroll, prev + (key.pageUp ? 5 : 1)));
      return;
    }
    if (key.pageDown || (key.downArrow && !draft)) {
      setScrollOffset((prev) => Math.max(0, prev - (key.pageDown ? 5 : 1)));
      return;
    }

    if (key.return) {
      if (draft.trim() && !busy) {
        void submitComposer(draft);
      }
      return;
    }
    if (key.backspace || key.delete) {
      setDraft((prev) => {
        const next = prev.slice(0, -1);
        if (!next) setDraftTarget(null);
        return next;
      });
      return;
    }
    if (!key.ctrl && !key.meta && input) {
      setDraft((prev) => {
        if (!prev) {
          const reqId =
            activeRequest?.type === 'question.requested' ? activeRequest.request?.id : undefined;
          if (reqId) {
            const step =
              questionState && questionState.requestId === reqId ? questionState.stepIndex : 0;
            setDraftTarget({ kind: 'question', requestId: reqId, stepIndex: step });
          } else {
            setDraftTarget({ kind: 'chat' });
          }
        }
        return prev + input;
      });
    }
  });

  if (inPickerMode) {
    const pickerHeight = Math.max(5, termRows - 6);
    const pickerStart = Math.max(
      0,
      Math.min(pickerCursor - pickerHeight + 1, pickerEntries.length - pickerHeight),
    );
    const pickerEnd = Math.min(pickerEntries.length, pickerStart + pickerHeight);
    const highlighted = pickerEntries[pickerCursor];
    return (
      <Box flexDirection="column">
        <Box gap={2}>
          <Text bold color="cyan">
            farmslot chat
          </Text>
          <Text dimColor>{gatewayUrl}</Text>
          {executionNodeId && <Text color="blue">{`node:${executionNodeId}`}</Text>}
          <Text dimColor>
            {highlighted?.canStartCopilot
              ? 'enter:inspect · s:start copilot · r:refresh · q:detach'
              : 'enter:attach · r:refresh · q:detach'}
          </Text>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {pickerEntries.length === 0 ? (
            <Text dimColor>
              No native sessions found. Create one with `farmslot chat new --name lead --attach`.
            </Text>
          ) : (
            <>
              {pickerEntries.slice(pickerStart, pickerEnd).map((entry, sliceIdx) => {
                const idx = pickerStart + sliceIdx;
                return (
                  <Text
                    key={entry.key}
                    inverse={idx === pickerCursor}
                    color={
                      idx === pickerCursor ? undefined : entry.isCopilot ? 'magenta' : undefined
                    }
                  >
                    {entry.label.padEnd(18)} {entry.statusLabel.padEnd(18)}{' '}
                    {entry.runnerModel.slice(0, 26).padEnd(26)} {entry.executionNodeId.padEnd(10)}{' '}
                    {entry.cwd}
                  </Text>
                );
              })}
              {pickerEntries.length > pickerHeight && (
                <Text dimColor>
                  {pickerCursor + 1}/{pickerEntries.length} — scroll with arrows
                </Text>
              )}
            </>
          )}
        </Box>
        {notice && (
          <Box marginTop={1}>
            <Text color="magenta">{notice}</Text>
          </Box>
        )}
      </Box>
    );
  }

  const copilotRunnerModel = copilotState
    ? (() => {
        const eff = copilotEffectiveRunnerModel(copilotState);
        return eff.model ? `${eff.runner}/${eff.model}` : eff.runner;
      })()
    : '';
  const statusColor = isStoppedCopilotView
    ? copilotState?.status === 'failed' || copilotState?.status === 'ambiguous'
      ? 'red'
      : 'yellow'
    : header?.status === 'idle'
      ? 'green'
      : header?.status === 'running' || header?.status === 'starting'
        ? 'cyan'
        : header?.status === 'waiting'
          ? 'yellow'
          : header?.status === 'failed'
            ? 'red'
            : 'gray';

  const contextColor =
    header?.contextFill?.tone === 'critical'
      ? 'red'
      : header?.contextFill?.tone === 'warn'
        ? 'yellow'
        : 'green';

  const isRunning = Boolean(
    liveSession && (liveSession.state === 'running' || liveSession.state === 'waiting'),
  );
  const activeQuestions =
    activeRequest?.type === 'question.requested' ? (activeRequest.request?.questions ?? []) : [];
  const activeQuestionStep =
    questionState && questionState.requestId === activeRequest?.request?.id
      ? questionState.stepIndex
      : 0;
  const activeQuestion = activeQuestions[activeQuestionStep];

  return (
    <Box flexDirection="column">
      {/* Single-line header */}
      <Box gap={1}>
        {isViewingCopilot && (
          <Text bold color="magenta">
            [copilot]
          </Text>
        )}
        {(!isViewingCopilot || (header?.title && header.title.toLowerCase() !== 'copilot')) && (
          <Text bold color="cyan">
            {header?.title ?? 'copilot'}
          </Text>
        )}
        <Text dimColor>{header?.runnerModel ?? copilotRunnerModel}</Text>
        {header?.slotId && <Text color="blue">{`[${header.slotId}]`}</Text>}
        {header?.contextFill && (
          <Text color={contextColor}>{`ctx:${header.contextFill.compactLabel}`}</Text>
        )}
        {header?.costLabel && <Text dimColor>{header.costLabel}</Text>}
        <Text color={statusColor}>
          {isStoppedCopilotView && copilotState
            ? `● copilot · ${effectiveCopilotDisplayStatus}`
            : `● ${header?.status ?? copilotState?.status ?? 'stopped'}`}
        </Text>
        <Text dimColor>{`[${displayMode}]`}</Text>
      </Box>

      {/* Transcript */}
      <Box flexDirection="column" marginTop={1} minHeight={4}>
        {visibleRows.length === 0 ? (
          <Text dimColor>
            {isStoppedCopilotView && !liveSession
              ? 'No prior Co-Pilot transcript recorded yet.'
              : matchingSnapshot
                ? isStoppedCopilotView
                  ? 'No saved turns in previous Co-Pilot session.'
                  : 'Session ready. Type a message below and press Enter.'
                : liveSession
                  ? 'Subscribing…'
                  : 'Co-Pilot is not started.'}
          </Text>
        ) : (
          visibleRows.map((row) => (
            <Text
              key={row.key}
              color={
                row.kind === 'user'
                  ? 'cyan'
                  : row.kind === 'error'
                    ? 'red'
                    : row.kind === 'tool'
                      ? 'yellow'
                      : undefined
              }
              dimColor={row.kind === 'thinking' || row.kind === 'meta'}
            >
              {row.text}
            </Text>
          ))
        )}
        {clampedScroll > 0 && (
          <Text dimColor>{`↑ scrolled ${clampedScroll} line(s) (PgDn to bottom)`}</Text>
        )}
      </Box>

      {/* Stopped Co-Pilot control banner */}
      {isStoppedCopilotView && copilotState && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={
            copilotState.status === 'failed' || copilotState.status === 'ambiguous'
              ? 'red'
              : 'yellow'
          }
          paddingX={1}
          marginTop={1}
        >
          <Text
            bold
            color={
              copilotState.status === 'failed' || copilotState.status === 'ambiguous'
                ? 'red'
                : 'yellow'
            }
          >
            {`Co-Pilot is ${effectiveCopilotDisplayStatus} · ${copilotRunnerModel} · ${copilotState.checkout.path} (${copilotState.checkout.branch})`}
          </Text>
          {(copilotState.terminalReason || copilotState.providerStatus?.reason) && (
            <Text dimColor>
              {copilotState.terminalReason ?? copilotState.providerStatus?.reason}
            </Text>
          )}
          {canStartStoppedCopilot ? (
            <>
              <Text color="yellow">Run /start to start Co-Pilot (safe) · /sessions · /detach</Text>
              {copilotState.autostartSafetyTier === 'dangerous' && (
                <Text dimColor>
                  Safe start uses sandboxed mode unless an approved dangerous launch matches; for
                  explicit dangerous start use `farmslot rpc copilot.start` with confirmation.
                </Text>
              )}
            </>
          ) : (
            <Text color="red">
              {copilotState.status === 'ambiguous'
                ? 'Resolve the legacy Co-Pilot terminal before starting via `copilot.start`.'
                : 'Wait for Co-Pilot to finish stopping before starting again.'}
            </Text>
          )}
        </Box>
      )}

      {/* Inline blocking prompt */}
      {activeRequest?.type === 'approval.requested' && activeRequest.request && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginTop={1}
        >
          <Text bold color="yellow">
            Approval required: {activeRequest.request.title}
          </Text>
          {activeRequest.request.tool?.command && (
            <Text dimColor>{`$ ${activeRequest.request.tool.command}`}</Text>
          )}
          {activeRequest.request.detail && <Text dimColor>{activeRequest.request.detail}</Text>}
          <Text color="yellow">[y] Approve · [n] Reject</Text>
        </Box>
      )}

      {activeRequest?.type === 'question.requested' && activeRequest.request && activeQuestion && (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="cyan"
          paddingX={1}
          marginTop={1}
        >
          <Text bold color="cyan">
            Question ({activeQuestionStep + 1}/{activeQuestions.length}):{' '}
            {activeRequest.request.title}
          </Text>
          <Text>{activeQuestion.prompt}</Text>
          {activeQuestion.options.map((opt, idx) => (
            <Text key={opt.label} dimColor>
              {`  [${idx + 1}] ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`}
            </Text>
          ))}
          <Text color="cyan">
            {activeQuestion.multiSelect
              ? 'Type comma-separated option numbers or answers below and press Enter'
              : 'Type option number or answer below and press Enter'}
          </Text>
        </Box>
      )}

      {/* Composer */}
      <Box marginTop={1}>
        <Text bold color={isRunning ? 'yellow' : 'green'}>
          {activeRequest?.type === 'question.requested'
            ? `answer ${activeQuestionStep + 1}/${Math.max(1, activeQuestions.length)}> `
            : isRunning
              ? 'steer/queue> '
              : '> '}
        </Text>
        <Text>{draft}</Text>
        <Text inverse> </Text>
      </Box>

      {/* Footer / notice */}
      <Box gap={2}>
        <Text dimColor>Ctrl+O:mode · Esc:stop · /steer · /rename · /detach (Ctrl+C)</Text>
        {notice && <Text color="magenta">{notice}</Text>}
      </Box>
    </Box>
  );
}
