import { type RefObject, useMemo } from 'react';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type NativeTurnUsage,
  resolveSupersededCardEntryKeys,
} from '@farmslot/protocol';
import { nativeDeliveryLabel } from '@farmslot/protocol/client-cache';

import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import {
  type NativeTranscriptItem,
  nativeTranscriptListForMode,
} from '../../lib/native-conversation';
import { type NativeDisplayMode, resolveFoldOpenForMode } from '../../lib/native-display-mode';
import {
  resolveLiveToolKeys,
  resolveStreamingThinkingKeys,
  resolveTurnUsageByEntryKey,
  resolveWorkFoldLabels,
} from '../../lib/native-streaming-ui';

import type { useNativeConversationController } from './use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface TranscriptRenderState {
  openFolds: ReadonlySet<number>;
  expandedQuietTurns: ReadonlySet<string>;
  displayMode: NativeDisplayMode;
  workFoldLabels: ReadonlyMap<number, string>;
  streamingThinkingKeys: ReadonlySet<number>;
  liveToolKeys: ReadonlySet<number>;
  thinkingOverrides: Readonly<Record<string, boolean>>;
  turnUsageByEntryKey: ReadonlyMap<number, NativeTurnUsage>;
  supersededCardKeys: ReadonlySet<number>;
  cardSessionScope: string;
  cardReceipts: Controller['viewModel']['cardReceipts'];
  canSendInput: boolean;
  implementKey: number | undefined;
  implementing: boolean;
  workspace: Controller['viewModel']['workspace'];
  turnDiffs: Controller['viewModel']['turnDiffs'];
  sentAttachmentPreviews: Controller['viewModel']['sentAttachmentPreviews'];
  pendingText: string | undefined;
  pendingAttachments: Controller['viewModel']['pendingAttachments'];
  delivery: string;
  canSteerQueued: boolean;
  canEdit: boolean;
  writable: boolean;
  busy: boolean;
  responses: Controller['viewModel']['responses'];
  generation: string | undefined;
  canAnswer: boolean;
  canApprove: boolean;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}

export interface UseTranscriptDerivedStateParams {
  vm: Controller['viewModel'];
  displayMode: NativeDisplayMode;
  cardSessionScope: string;
  foldOpen: Record<string, boolean>;
  foldChoices: string;
  expandedQuietTurns: ReadonlySet<string>;
  thinkingOverrides: Record<string, boolean>;
  watchedToolsRef: RefObject<Set<number>>;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}

function buildTranscriptSignatures(derived: {
  workFoldLabels: ReadonlyMap<number, string>;
  streamingThinkingKeys: ReadonlySet<number>;
  liveToolKeys: ReadonlySet<number>;
  turnUsageByEntryKey: ReadonlyMap<number, NativeTurnUsage>;
  supersededCardKeys: ReadonlySet<number>;
}) {
  return {
    workFoldLabelsSignature:
      derived.workFoldLabels.size === 0
        ? ''
        : [...derived.workFoldLabels].map(([key, label]) => `${key}:${label}`).join('|'),
    streamingThinkingSignature:
      derived.streamingThinkingKeys.size === 0 ? '' : [...derived.streamingThinkingKeys].join(','),
    liveToolsSignature: derived.liveToolKeys.size === 0 ? '' : [...derived.liveToolKeys].join(','),
    turnUsageSignature:
      derived.turnUsageByEntryKey.size === 0
        ? ''
        : [...derived.turnUsageByEntryKey]
            .map(([key, usage]) => `${key}:${JSON.stringify(usage)}`)
            .join('|'),
    supersededCardsSignature:
      derived.supersededCardKeys.size === 0 ? '' : [...derived.supersededCardKeys].join(','),
  };
}

function buildTranscriptRenderState(params: {
  vm: Controller['viewModel'];
  displayMode: NativeDisplayMode;
  cardSessionScope: string;
  expandedQuietTurns: ReadonlySet<string>;
  thinkingOverrides: Record<string, boolean>;
  delivery: string;
  derived: {
    openFolds: ReadonlySet<number>;
    workFoldLabels: ReadonlyMap<number, string>;
    streamingThinkingKeys: ReadonlySet<number>;
    liveToolKeys: ReadonlySet<number>;
    turnUsageByEntryKey: ReadonlyMap<number, NativeTurnUsage>;
    supersededCardKeys: ReadonlySet<number>;
  };
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}): TranscriptRenderState {
  const { vm, derived } = params;
  return {
    openFolds: derived.openFolds,
    expandedQuietTurns: params.expandedQuietTurns,
    displayMode: params.displayMode,
    workFoldLabels: derived.workFoldLabels,
    streamingThinkingKeys: derived.streamingThinkingKeys,
    liveToolKeys: derived.liveToolKeys,
    thinkingOverrides: params.thinkingOverrides,
    turnUsageByEntryKey: derived.turnUsageByEntryKey,
    supersededCardKeys: derived.supersededCardKeys,
    cardSessionScope: params.cardSessionScope,
    cardReceipts: vm.cardReceipts,
    canSendInput: vm.canSendInput,
    implementKey: vm.implementKey,
    implementing: vm.implementing,
    workspace: vm.workspace,
    turnDiffs: vm.turnDiffs,
    sentAttachmentPreviews: vm.sentAttachmentPreviews,
    pendingText: vm.pendingText,
    pendingAttachments: vm.pendingAttachments,
    delivery: params.delivery,
    canSteerQueued: vm.canSteerQueued,
    canEdit: vm.canEdit,
    writable: vm.writable,
    busy: vm.busy,
    responses: vm.responses,
    generation: vm.session?.generation,
    canAnswer: !!vm.session?.capabilities.questions,
    canApprove: !!vm.session?.capabilities.approvals,
    onNavigateCard: params.onNavigateCard,
    onOpenMediaItem: params.onOpenMediaItem,
    gatewayUrl: params.gatewayUrl,
    artifactAuthHeaders: params.artifactAuthHeaders,
  };
}

function useTranscriptListExtraData(params: {
  input: UseTranscriptDerivedStateParams;
  delivery: string;
  renderState: TranscriptRenderState;
  signatures: ReturnType<typeof buildTranscriptSignatures>;
}) {
  const { input, delivery, renderState, signatures } = params;
  const { vm, foldChoices, expandedQuietTurns, displayMode } = input;
  const {
    workFoldLabelsSignature,
    streamingThinkingSignature,
    liveToolsSignature,
    turnUsageSignature,
    supersededCardsSignature,
  } = signatures;

  return useMemo(
    () => ({
      foldChoices,
      expandedQuietTurns,
      displayMode,
      workFoldLabelsSignature,
      streamingThinkingSignature,
      liveToolsSignature,
      turnUsageSignature,
      supersededCardsSignature,
      thinkingOverrides: input.thinkingOverrides,
      cardSessionScope: input.cardSessionScope,
      cardReceipts: vm.cardReceipts,
      canSendInput: vm.canSendInput,
      implementKey: vm.implementKey,
      implementing: vm.implementing,
      workspace: vm.workspace,
      turnDiffs: vm.turnDiffs,
      sentAttachmentPreviews: vm.sentAttachmentPreviews,
      pendingText: vm.pendingText,
      pendingAttachments: vm.pendingAttachments,
      delivery,
      canSteerQueued: vm.canSteerQueued,
      canEdit: vm.canEdit,
      writable: vm.writable,
      busy: vm.busy,
      responses: vm.responses,
      generation: renderState.generation,
      canAnswer: renderState.canAnswer,
      canApprove: renderState.canApprove,
      onNavigateCard: input.onNavigateCard,
      onOpenMediaItem: input.onOpenMediaItem,
      gatewayUrl: input.gatewayUrl,
      artifactAuthHeaders: input.artifactAuthHeaders,
    }),
    [
      foldChoices,
      expandedQuietTurns,
      displayMode,
      workFoldLabelsSignature,
      streamingThinkingSignature,
      liveToolsSignature,
      turnUsageSignature,
      supersededCardsSignature,
      input.thinkingOverrides,
      input.cardSessionScope,
      vm.cardReceipts,
      vm.canSendInput,
      vm.implementKey,
      vm.implementing,
      vm.workspace,
      vm.turnDiffs,
      vm.sentAttachmentPreviews,
      vm.pendingText,
      vm.pendingAttachments,
      delivery,
      vm.canSteerQueued,
      vm.canEdit,
      vm.writable,
      vm.busy,
      vm.responses,
      renderState.generation,
      renderState.canAnswer,
      renderState.canApprove,
      input.onNavigateCard,
      input.onOpenMediaItem,
      input.gatewayUrl,
      input.artifactAuthHeaders,
    ],
  );
}

export function useTranscriptDerivedState(params: UseTranscriptDerivedStateParams): {
  items: NativeTranscriptItem[];
  openFolds: ReadonlySet<number>;
  listExtraData: Record<string, unknown>;
  renderState: TranscriptRenderState;
} {
  const { vm, displayMode, foldOpen, foldChoices, expandedQuietTurns, watchedToolsRef } = params;
  const pendingCommandId = vm.pendingText !== undefined ? vm.pending?.commandId : undefined;

  const derived = useMemo(() => {
    const folds = new Map(
      vm.rows.flatMap((row) => (row.kind === 'work' ? [[row.key, row] as const] : [])),
    );
    const foldIsOpen = (key: number) =>
      resolveFoldOpenForMode(key, folds.get(key), watchedToolsRef.current, foldOpen, displayMode);
    return {
      ...nativeTranscriptListForMode(vm.rows, {
        mode: displayMode,
        foldIsOpen,
        expandedQuietTurns,
        sessionState: vm.session?.state,
        pendingCommandId,
        requests: vm.requests,
      }),
      workFoldLabels: resolveWorkFoldLabels(vm.rows),
      streamingThinkingKeys: resolveStreamingThinkingKeys(vm.rows),
      liveToolKeys: resolveLiveToolKeys(vm.rows, vm.session?.state),
      turnUsageByEntryKey: resolveTurnUsageByEntryKey(vm.rows),
      supersededCardKeys: resolveSupersededCardEntryKeys(vm.entries),
    };
  }, [
    vm.rows,
    vm.entries,
    vm.session?.state,
    foldChoices,
    displayMode,
    expandedQuietTurns,
    pendingCommandId,
    vm.requests,
    watchedToolsRef,
  ]);

  const signatures = useMemo(() => buildTranscriptSignatures(derived), [derived]);
  const delivery = nativeDeliveryLabel(vm.receipt);
  const renderState = buildTranscriptRenderState({ ...params, delivery, derived });
  const listExtraData = useTranscriptListExtraData({
    input: params,
    delivery,
    renderState,
    signatures,
  });

  return { items: derived.items, openFolds: derived.openFolds, listExtraData, renderState };
}
