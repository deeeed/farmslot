import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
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
  livenessSummary: NativeSessionLivenessSummary | null;
  readObservations: LabelledReadObservation[];
  openArtifacts: () => void;
  closeArtifacts: () => void;
  openContextMeter: () => void;
  closeContextMeter: () => void;
  handleCompactContext: () => void;
  handleNewSessionFromContext?: () => void;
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

  const retainedLivenessRef = useRef<NativeSessionLivenessSummary | null>(null);
  const lastEventAt = vm.historyObservation.data?.lastEventAt;
  const livenessSummary = useMemo(() => {
    const next = summarizeNativeSessionLiveness({
      events: vm.events,
      lastEventAt,
    });
    const prev = retainedLivenessRef.current;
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
    retainedLivenessRef.current = next;
    return next;
  }, [vm.events, lastEventAt]);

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
