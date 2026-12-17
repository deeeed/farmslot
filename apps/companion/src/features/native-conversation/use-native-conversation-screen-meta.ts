import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  deriveNativeSessionAnalytics,
  type NativeSessionAnalytics,
  type NativeSessionLivenessSummary,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

import {
  applyQueuedCardReplies,
  type ConversationArtifactCounts,
  type ConversationArtifactItem,
  countConversationArtifactDecisions,
  extractConversationArtifacts,
} from '../../lib/native-artifacts';
import { buildSessionCompactPrompt } from '../../lib/native-slash-commands';
import type { LabelledReadObservation } from '../../lib/resource-read-status';

import {
  classifyAssistantEntryChange,
  hasContextFillEventInSlice,
  isStrictEventAppend,
  resolveActiveAssistantTextTurnKey,
  resolveIncrementalLivenessSummary,
  tailAffectsSessionAnalytics,
} from './screen-meta-gating';
import type { useNativeConversationController } from './use-native-conversation-controller';

const STREAMING_ARTIFACT_COUNT_THROTTLE_MS = 500;

type ScreenController = ReturnType<typeof useNativeConversationController>;

export interface ConversationScreenMeta {
  artifactsOpen: boolean;
  contextMeterOpen: boolean;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
  artifactCount: number;
  openDecisionCount: number;
  artifacts: readonly ConversationArtifactItem[];
  contextFill: NativeContextFillMetrics | null;
  sessionAnalytics: NativeSessionAnalytics | null;
  livenessSummary: NativeSessionLivenessSummary | null;
  readObservations: LabelledReadObservation[];
  openArtifacts: () => void;
  closeArtifacts: () => void;
  openContextMeter: () => void;
  closeContextMeter: () => void;
  handleCompactContext: () => void;
  handleNewSessionFromContext?: () => void;
}

function useRetainedLivenessSummary(
  events: ScreenController['viewModel']['events'],
  lastEventAt: string | undefined,
): NativeSessionLivenessSummary | null {
  const retainedRef = useRef<{
    events: ScreenController['viewModel']['events'];
    summary: NativeSessionLivenessSummary | null;
  }>({ events: [], summary: null });
  return useMemo(() => {
    const next = resolveIncrementalLivenessSummary({
      prev: retainedRef.current.summary,
      prevEvents: retainedRef.current.events,
      nextEvents: events,
      lastEventAt,
    });
    retainedRef.current = { events, summary: next };
    return next;
  }, [events, lastEventAt]);
}

function subagentMetricsEqual(
  a: NativeSessionAnalytics['subagents'],
  b: NativeSessionAnalytics['subagents'],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.label !== y.label ||
      x.status !== y.status ||
      x.tokens !== y.tokens ||
      x.costUsd !== y.costUsd ||
      x.elapsedMs !== y.elapsedMs ||
      x.model !== y.model ||
      x.description !== y.description
    ) {
      return false;
    }
  }
  return true;
}

function tokenTotalsEqual(a: NativeSessionAnalytics, b: NativeSessionAnalytics): boolean {
  return (
    a.hasData === b.hasData &&
    a.totalTurns === b.totalTurns &&
    a.totalUserMessages === b.totalUserMessages &&
    a.totalAssistantMessages === b.totalAssistantMessages &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens &&
    a.reasoningTokens === b.reasoningTokens &&
    a.totalTokens === b.totalTokens &&
    a.costUsd === b.costUsd &&
    a.costSource === b.costSource
  );
}

function sessionAnalyticsEqual(a: NativeSessionAnalytics, b: NativeSessionAnalytics): boolean {
  return (
    tokenTotalsEqual(a, b) &&
    a.compactionCount === b.compactionCount &&
    a.compactionTokensReclaimed === b.compactionTokensReclaimed &&
    a.latestCompaction?.boundaryId === b.latestCompaction?.boundaryId &&
    a.latestCompaction?.preTokens === b.latestCompaction?.preTokens &&
    a.latestCompaction?.postTokens === b.latestCompaction?.postTokens &&
    a.subagentCount === b.subagentCount &&
    a.subagentTokensTotal === b.subagentTokensTotal &&
    a.subagentCostUsdTotal === b.subagentCostUsdTotal &&
    a.lastTokensPerSecond === b.lastTokensPerSecond &&
    a.compactSummaryLine === b.compactSummaryLine &&
    subagentMetricsEqual(a.subagents, b.subagents)
  );
}

function useRetainedSessionAnalytics(
  session: ScreenController['viewModel']['session'],
  events: ScreenController['viewModel']['events'],
  cumulative: Parameters<typeof deriveNativeSessionAnalytics>[0]['cumulative'],
): NativeSessionAnalytics | null {
  const retainedRef = useRef<{
    session: ScreenController['viewModel']['session'];
    events: ScreenController['viewModel']['events'];
    cumulative: Parameters<typeof deriveNativeSessionAnalytics>[0]['cumulative'];
    activeAssistantTurnKey: string | null;
    analytics: NativeSessionAnalytics | null;
  } | null>(null);

  return useMemo(() => {
    const prev = retainedRef.current;
    if (
      prev &&
      prev.session === session &&
      prev.cumulative === cumulative &&
      isStrictEventAppend(prev.events, events) &&
      !tailAffectsSessionAnalytics(events, prev.events.length, prev.activeAssistantTurnKey)
    ) {
      prev.events = events;
      return prev.analytics;
    }
    const next = session ? deriveNativeSessionAnalytics({ session, events, cumulative }) : null;
    const result =
      prev?.analytics && next && sessionAnalyticsEqual(prev.analytics, next)
        ? prev.analytics
        : next;
    retainedRef.current = {
      session,
      events,
      cumulative,
      activeAssistantTurnKey: resolveActiveAssistantTextTurnKey(events),
      analytics: result,
    };
    return result;
  }, [session, events, cumulative]);
}

function queuedCommandsSignature(commands: ScreenController['viewModel']['commands']): string {
  let signature = '';
  for (const command of commands) {
    if (isNativeReceiptActivelyQueued(command)) {
      signature += `${command.commandId}:${command.text ?? ''}\0`;
    }
  }
  return signature;
}

interface ArtifactCountsInput {
  scope: string;
  entries: ScreenController['viewModel']['entries'];
  cardReceipts: ScreenController['viewModel']['cardReceipts'];
  commands: ScreenController['viewModel']['commands'];
  queuedSig: string;
}

function conversationArtifactCounts(input: ArtifactCountsInput): ConversationArtifactCounts {
  return countConversationArtifactDecisions(
    applyQueuedCardReplies(
      extractConversationArtifacts(input.entries, {
        sessionScope: input.scope,
        cardReceipts: input.cardReceipts,
      }),
      input.commands,
    ),
  );
}

function useThrottledArtifactCounts(
  entries: ScreenController['viewModel']['entries'],
  streaming: boolean,
  scope: string,
  cardReceipts: ScreenController['viewModel']['cardReceipts'],
  commands: ScreenController['viewModel']['commands'],
): ConversationArtifactCounts {
  const input: ArtifactCountsInput = {
    scope,
    entries,
    cardReceipts,
    commands,
    queuedSig: queuedCommandsSignature(commands),
  };
  const [counts, setCounts] = useState(() => conversationArtifactCounts(input));
  const stateRef = useRef<
    ArtifactCountsInput & { counts: ConversationArtifactCounts; lastComputedAt: number }
  >({ ...input, counts, lastComputedAt: Date.now() });
  const latestRef = useRef(input);
  latestRef.current = input;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const prev = stateRef.current;
  const changeKind =
    prev.scope !== scope ? 'structural' : classifyAssistantEntryChange(prev.entries, entries);

  // A receipt (submit, queued host reply, or dismiss) changes the open count at once, even mid-stream.
  const needsImmediate =
    prev.scope !== scope ||
    prev.cardReceipts !== cardReceipts ||
    prev.queuedSig !== input.queuedSig ||
    changeKind === 'structural' ||
    (!streaming && changeKind === 'in-place-assistant');

  let effectiveCounts = prev.counts;
  if (needsImmediate) {
    effectiveCounts = conversationArtifactCounts(input);
    stateRef.current = { ...input, counts: effectiveCounts, lastComputedAt: Date.now() };
  } else if (changeKind === 'none') {
    prev.entries = entries;
  }

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
    const recompute = (nextInput: ArtifactCountsInput) => {
      const next = conversationArtifactCounts(nextInput);
      stateRef.current = { ...nextInput, counts: next, lastComputedAt: Date.now() };
      setCounts(next);
    };

    if (needsImmediate) {
      clearTimer();
      if (counts !== effectiveCounts) setCounts(effectiveCounts);
      return;
    }
    if (changeKind !== 'in-place-assistant') return;

    const elapsed = Date.now() - stateRef.current.lastComputedAt;
    if (elapsed >= STREAMING_ARTIFACT_COUNT_THROTTLE_MS) {
      clearTimer();
      recompute(latestRef.current);
      return;
    }

    if (timerRef.current === undefined) {
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        recompute(latestRef.current);
      }, STREAMING_ARTIFACT_COUNT_THROTTLE_MS - elapsed);
    }
  }, [
    cardReceipts,
    changeKind,
    commands,
    counts,
    effectiveCounts,
    entries,
    input.queuedSig,
    needsImmediate,
    scope,
  ]);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    },
    [],
  );

  return effectiveCounts;
}

function useRetainedContextFill(
  session: ScreenController['viewModel']['session'],
  events: ScreenController['viewModel']['events'],
  cardSessionScope: string,
): NativeContextFillMetrics | null {
  const retainedContextFill = useRef<{
    scope: string;
    session: ScreenController['viewModel']['session'];
    events: ScreenController['viewModel']['events'];
    metrics: NativeContextFillMetrics | null;
    lastNonNull: NativeContextFillMetrics | null;
  } | null>(null);

  return useMemo(() => {
    const prev = retainedContextFill.current;
    if (
      prev &&
      prev.scope === cardSessionScope &&
      prev.session === session &&
      isStrictEventAppend(prev.events, events) &&
      !hasContextFillEventInSlice(events, prev.events.length)
    ) {
      prev.events = events;
      return prev.metrics;
    }
    const retained = prev?.scope === cardSessionScope ? prev.lastNonNull : null;
    const resolved = resolveNativeSessionContextFill(session, events, retained);
    retainedContextFill.current = {
      scope: cardSessionScope,
      session,
      events,
      metrics: resolved,
      lastNonNull: resolved ?? retained,
    };
    return resolved;
  }, [session, events, cardSessionScope]);
}

/**
 * Owns conversation-level sheet toggles (artifacts, context meter), retained context
 * fill metrics, slash-command notice feedback, and read-observation summaries.
 */
export function useConversationScreenMeta(params: {
  vm: ScreenController['viewModel'];
  actions: ScreenController['actions'];
  selected: boolean;
  cardSessionScope: string;
  onNewSessionHere?: () => void;
}): ConversationScreenMeta {
  const { vm, actions, selected, cardSessionScope, onNewSessionHere } = params;
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [contextMeterOpen, setContextMeterOpen] = useState(false);
  const [slashNotice, setSlashNotice] = useState('');

  useEffect(() => {
    setArtifactsOpen(false);
    setContextMeterOpen(false);
    setSlashNotice('');
  }, [cardSessionScope]);

  const isStreaming = vm.session?.state === 'running';
  const artifactCounts = useThrottledArtifactCounts(
    vm.entries,
    isStreaming,
    cardSessionScope,
    vm.cardReceipts,
    vm.commands,
  );
  const artifacts = useMemo(
    () =>
      artifactsOpen
        ? applyQueuedCardReplies(
            extractConversationArtifacts(vm.entries, {
              sessionScope: cardSessionScope,
              cardReceipts: vm.cardReceipts,
            }),
            vm.commands,
          )
        : [],
    [artifactsOpen, vm.entries, cardSessionScope, vm.cardReceipts, vm.commands],
  );

  const contextFill = useRetainedContextFill(vm.session, vm.events, cardSessionScope);

  const historyData = vm.historyObservation.data;
  const cumulativeAnalytics =
    vm.session && historyData?.session.id === vm.session.id ? historyData.analytics : undefined;
  const sessionAnalytics = useRetainedSessionAnalytics(vm.session, vm.events, cumulativeAnalytics);

  const livenessSummary = useRetainedLivenessSummary(
    vm.events,
    vm.historyObservation.data?.lastEventAt,
  );

  const readObservations = useMemo<LabelledReadObservation[]>(() => {
    const reads: LabelledReadObservation[] = [];
    if (selected) {
      reads.push({ observation: vm.historyObservation, label: 'conversation history' });
    }
    if (vm.runObservation) {
      reads.push({ observation: vm.runObservation, label: 'conversation run' });
    }
    return reads;
  }, [selected, vm.historyObservation, vm.runObservation]);

  const openArtifacts = useCallback(() => setArtifactsOpen(true), []);
  const closeArtifacts = useCallback(() => setArtifactsOpen(false), []);
  const openContextMeter = useCallback(() => setContextMeterOpen(true), []);
  const closeContextMeter = useCallback(() => setContextMeterOpen(false), []);
  const handleCompactContext = useCallback(() => {
    setContextMeterOpen(false);
    void actions.sendText(buildSessionCompactPrompt(vm.session));
  }, [actions, vm.session]);
  const handleNewSessionFromContext = useMemo(
    () =>
      onNewSessionHere
        ? () => {
            setContextMeterOpen(false);
            onNewSessionHere();
          }
        : undefined,
    [onNewSessionHere],
  );

  return {
    artifactsOpen,
    contextMeterOpen,
    slashNotice,
    setSlashNotice,
    artifactCount: artifactCounts.total,
    openDecisionCount: artifactCounts.openDecisionCount,
    artifacts,
    contextFill,
    sessionAnalytics,
    livenessSummary,
    readObservations,
    openArtifacts,
    closeArtifacts,
    openContextMeter,
    closeContextMeter,
    handleCompactContext,
    handleNewSessionFromContext,
  };
}
