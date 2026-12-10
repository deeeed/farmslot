import { type RefObject, useMemo } from 'react';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type NativeSessionInfo,
  type NativeTurnUsage,
  resolveSupersededCardEntryKeys,
} from '@farmslot/protocol';
import { nativeDeliveryLabel, type NativeTimelineRow } from '@farmslot/protocol/client-cache';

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
  streamingAssistantKey: number | undefined;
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

/** Fast primitive-field signature for `NativeTurnUsage` without JSON serialization. */
export function turnUsageSignature(usage: NativeTurnUsage): string {
  const t = usage.tokens;
  const c = usage.context;
  const cost = usage.cost;
  const localFlag = usage.local === true ? '1' : usage.local === false ? '0' : '';
  const base =
    `${usage.inputTokens ?? ''},${usage.outputTokens ?? ''},${usage.reasoningTokens ?? ''},` +
    `${usage.cacheReadTokens ?? ''},${usage.cacheWriteTokens ?? ''},${usage.costUsd ?? ''},` +
    `${usage.tokensPerSecond ?? ''},${usage.elapsedMs ?? ''},${localFlag};` +
    (t
      ? `${t.inputTokens},${t.outputTokens},${t.totalTokens},${t.cachedReadTokens ?? ''},${t.cachedWriteTokens ?? ''},${t.thoughtTokens ?? ''}`
      : '') +
    `;${c ? `${c.used}/${c.size}` : ''};${cost ? `${cost.amount}:${cost.currency}` : ''}`;
  if (!usage.modelUsage) return base;
  const models = Object.keys(usage.modelUsage)
    .sort()
    .map((model) => {
      const m = usage.modelUsage![model]!;
      return (
        `${model}=${m.inputTokens},${m.outputTokens},${m.totalTokens},` +
        `${m.cacheCreation ?? ''},${m.cacheRead ?? ''},${m.reasoningOutputTokens ?? ''},` +
        `${m.modelCalls ?? ''},${m.costUsd ?? ''},${m.providerReportedCostUsd ?? ''}`
      );
    })
    .join(',');
  return `${base};${models}`;
}

/** Key of the actively streaming assistant entry in an open running turn, or undefined when settled. */
export function resolveStreamingAssistantKey(
  rows: readonly NativeTimelineRow[],
  sessionState?: NativeSessionInfo['state'],
): number | undefined {
  if (sessionState !== 'running') return undefined;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === 'work') return undefined;
    if (row.entry.kind === 'user') return undefined;
    if (
      row.entry.kind === 'status' &&
      (row.entry.event.type === 'turn.completed' || row.entry.event.type === 'session.closed')
    ) {
      return undefined;
    }
    if (row.entry.kind === 'assistant') return row.key;
  }
  return undefined;
}

export function buildTranscriptSignatures(derived: {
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
            .map(([key, usage]) => `${key}:${turnUsageSignature(usage)}`)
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
    streamingAssistantKey: number | undefined;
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
    streamingAssistantKey: derived.streamingAssistantKey,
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
      streamingAssistantKey: renderState.streamingAssistantKey,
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
      renderState.streamingAssistantKey,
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
      streamingAssistantKey: resolveStreamingAssistantKey(vm.rows, vm.session?.state),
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
