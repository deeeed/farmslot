import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  deriveNativeSessionAnalytics,
  type NativeSessionAnalytics,
  type NativeSessionLivenessSummary,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import {
  type ConversationArtifactItem,
  countConversationArtifacts,
  extractConversationArtifacts,
} from '../../lib/native-artifacts';
import { buildSessionCompactPrompt } from '../../lib/native-slash-commands';
import type { LabelledReadObservation } from '../../lib/resource-read-status';

import type { useNativeConversationController } from './use-native-conversation-controller';

type ScreenController = ReturnType<typeof useNativeConversationController>;

export interface ConversationScreenMeta {
  artifactsOpen: boolean;
  contextMeterOpen: boolean;
  slashNotice: string;
  setSlashNotice: (notice: string) => void;
  artifactCount: number;
  artifacts: ConversationArtifactItem[];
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
  const retainedRef = useRef<NativeSessionLivenessSummary | null>(null);
  return useMemo(() => {
    const next = summarizeNativeSessionLiveness({ events, lastEventAt });
    const prev = retainedRef.current;
    if (
      prev &&
      next &&
      Math.floor(prev.lastEventAtMs / 1000) === Math.floor(next.lastEventAtMs / 1000) &&
      prev.lastEventSummary === next.lastEventSummary &&
      prev.hasActiveTool === next.hasActiveTool &&
      prev.activeToolName === next.activeToolName
    ) {
      return prev;
    }
    retainedRef.current = next;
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
    a.costUsd === b.costUsd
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
  const retainedRef = useRef<NativeSessionAnalytics | null>(null);
  return useMemo(() => {
    const next = session ? deriveNativeSessionAnalytics({ session, events, cumulative }) : null;
    const prev = retainedRef.current;
    if (prev && next && sessionAnalyticsEqual(prev, next)) {
      return prev;
    }
    retainedRef.current = next;
    return next;
  }, [session, events, cumulative]);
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

  const artifactCount = useMemo(() => countConversationArtifacts(vm.entries), [vm.entries]);
  const artifacts = useMemo(
    () =>
      artifactsOpen
        ? extractConversationArtifacts(vm.entries, {
            sessionScope: cardSessionScope,
            cardReceipts: vm.cardReceipts,
          })
        : [],
    [artifactsOpen, vm.entries, cardSessionScope, vm.cardReceipts],
  );

  const retainedContextFill = useRef<{ scope: string; metrics: NativeContextFillMetrics } | null>(
    null,
  );
  const contextFill = useMemo(() => {
    const retained =
      retainedContextFill.current?.scope === cardSessionScope
        ? retainedContextFill.current.metrics
        : null;
    const resolved = resolveNativeSessionContextFill(vm.session, vm.events, retained);
    if (resolved) {
      retainedContextFill.current = { scope: cardSessionScope, metrics: resolved };
    } else if (retainedContextFill.current?.scope !== cardSessionScope) {
      retainedContextFill.current = null;
    }
    return resolved;
  }, [vm.session, vm.events, cardSessionScope]);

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
    artifactCount,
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
