import { Ionicons } from '@expo/vector-icons';
import { FlashList, type FlashListRef, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeMultimodalSummary,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  type QuickAskContext,
  resolveQuickAsksForContext,
  resolveSupersededCardEntryKeys,
  viewToggleMapField,
} from '@farmslot/protocol';
import {
  NATIVE_FOLLOW_LATEST,
  type NativeContextFillMetrics,
  nativeDeliveryLabel,
  type NativeFollow,
  nativeFollowGrew,
  nativeFollowLabel,
  nativeFollowScrolled,
  nativePlanOpen,
  nativeWatchTools,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { useViewChoice } from '../../components/view-state';
import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import { triggerImpactLight, triggerSelectionHaptic } from '../../lib/haptics';
import {
  type ConversationArtifactItem,
  countConversationArtifacts,
  extractConversationArtifacts,
} from '../../lib/native-artifacts';
import { resolveNativeComposerState } from '../../lib/native-composer';
import {
  nativeAwayFromEnd,
  type NativeTranscriptItem,
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
  nativeTranscriptListForMode,
} from '../../lib/native-conversation';
import {
  nativeDisplayModeLabel,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
} from '../../lib/native-display-mode';
import {
  buildSessionCompactPrompt,
  isLocalSessionSlashReady,
  matchSessionSlashCommands,
  type NativeSlashCommandSpec,
  resolveCompanionSlashSend,
  selectSessionSlashCommand,
} from '../../lib/native-slash-commands';
import {
  resolveLiveToolKeys,
  resolveStreamingThinkingKeys,
  resolveTurnUsageByEntryKey,
  resolveWorkFoldLabels,
} from '../../lib/native-streaming-ui';
import type { LabelledReadObservation } from '../../lib/resource-read-status';
import { isCopilotNativeSession } from '../../lib/sessions-screen';
import {
  toAttachmentPayloadFromLiveCapture,
  toUniversalTargetFromLiveCapture,
} from '../../lib/slot-live-screenshot';
import { colors } from '../../lib/theme';
import {
  appendVisualFeedbackToDraft,
  resolveAttachmentImageUri,
  type UniversalImageTarget,
} from '../../lib/universal-visual-feedback';
import { useQuickAsksStore } from '../../store/quick-asks';
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';
import type { ImageAnnotatorModalResult } from '../visual-review/components/ImageAnnotatorModal';

import { NativeAttachmentPreviewStrip } from './components/NativeAttachmentBar';
import { NativeContextFillPill } from './components/NativeContextMeterSheet';
import { NativeConversationModals } from './components/NativeConversationModals';
import { NativeJumpLatestPill } from './components/NativeJumpLatestPill';
import { NativeLiveActivityPill } from './components/NativeLiveActivityPill';
import { NativeProfilePicker } from './components/NativeProfilePicker';
import { NativeQuickSteerBar } from './components/NativeQuickSteerBar';
import { NativeQuietTurnCard } from './components/NativeQuietTurnCard';
import { NativeRequestCard } from './components/NativeRequestCard';
import { NativeRunProgressStrip } from './components/NativeRunProgressStrip';
import { NativeSessionSetup } from './components/NativeSessionSetup';
import { NativeSessionState } from './components/NativeSessionState';
import { NativeSlashCommandBar } from './components/NativeSlashCommandBar';
import { NativePendingMessageCard, NativeTimelineCard } from './components/NativeTimelineCard';
import { NativeVoiceDictationBar } from './components/NativeVoiceDictationBar';
import { NativeWorkCard } from './components/NativeWorkCard';
import { nativeStyles as styles } from './styles/native-conversation.styles';
import {
  decideCaptureTriggerAction,
  type RecentRecipeFrame,
  toUniversalTargetFromRecipeFrame,
} from './live-capture-sources-model';
import { buildQuickSteerChips, type QuickSteerChip } from './native-quick-steer-model';
import { loadRecipeFrameAttachment } from './recipe-frame-attachment';
import { useLocalVoiceDictation } from './use-local-voice-dictation';
import type { useNativeConversationController } from './use-native-conversation-controller';
import { useNativeDisplayMode } from './use-native-display-mode';

type Screen = ReturnType<typeof useNativeConversationController>;
export function NativeConversationScreen({
  viewModel: vm,
  actions,
  selected,
  embedded = false,
  transparentBackground = false,
  disableKeyboardAvoiding = false,
  bottomSafeArea,
  keyboardVerticalOffset,
  voiceTriggerSeq,
  hideRunProgressStrip = false,
  copilotNativeSession,
  copilotIdentityPending = false,
  onOpenCopilot,
  onSelect,
  onNavigateCard,
  onOpenMediaItem,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenVoiceSettings,
  quickAskContext = 'session',
  hideQuickAsks = false,
  onOpenQuickAsksSettings,
  onNewSessionHere,
  liveSlotCapture,
  recentRecipeFrames = [],
  onOpenSlotEvidence,
  watched = false,
  onToggleWatch,
}: Screen & {
  selected: boolean;
  embedded?: boolean;
  transparentBackground?: boolean;
  disableKeyboardAvoiding?: boolean;
  bottomSafeArea?: boolean;
  keyboardVerticalOffset?: number;
  voiceTriggerSeq?: number;
  hideRunProgressStrip?: boolean;
  copilotNativeSession?: NativeSessionTargetParams;
  copilotIdentityPending?: boolean;
  onOpenCopilot?: () => void;
  onSelect: (session: NativeSessionInfo) => void;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
  onOpenVoiceSettings?: () => void;
  quickAskContext?: QuickAskContext;
  hideQuickAsks?: boolean;
  onOpenQuickAsksSettings?: () => void;
  onNewSessionHere?: () => void;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames?: readonly RecentRecipeFrame[];
  onOpenSlotEvidence?: () => void;
  watched?: boolean;
  onToggleWatch?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const list = useRef<FlashListRef<NativeTranscriptItem>>(null);
  const draftInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const [follow, setFollow] = useState(NATIVE_FOLLOW_LATEST);
  const viewport = useRef({ offset: 0, height: 0, content: 0 });
  const distanceFromEnd = (contentHeight: number) =>
    contentHeight - viewport.current.offset - viewport.current.height;
  /** The reader opened or closed an entry, so the next size change is theirs, not new output. */
  const disclosed = useRef(false);
  const disclose = useCallback(() => {
    disclosed.current = true;
  }, []);
  /**
   * Set while this screen scrolls to the end itself. The list reaches a far end in steps, and the
   * offsets on the way are not the reader leaving it. Set only when the jump has somewhere to go,
   * since a jump that moves nothing sends no scroll event to end it; reaching the end, or the
   * reader's own drag, ends it.
   */
  const autoScrolling = useRef(false);
  const scrollToLatest = useCallback((contentHeight: number) => {
    autoScrolling.current = nativeAwayFromEnd(
      contentHeight - viewport.current.offset - viewport.current.height,
    );
    void list.current?.scrollToEnd({ animated: false });
  }, []);
  const handleJumpToLatest = useCallback(() => {
    setFollow(NATIVE_FOLLOW_LATEST);
    scrollToLatest(viewport.current.content);
  }, [scrollToLatest]);
  const watchedTools = useRef(new Set<number>());
  /** Folds the reader opened or closed, by the key of the entry that ended the turn. */
  const [foldOpen, setFoldOpen] = useViewChoice(viewToggleMapField('folds'));
  /** Manual expand/collapse toggles for thinking entries, keyed by entry sequence. */
  const [thinkingOverrides, setThinkingOverrides] = useState<Record<string, boolean>>({});
  /** Persisted display mode (`quiet` | `standard` | `verbose`), defaulting to `standard`. */
  const displayModeController = useNativeDisplayMode();
  const displayMode = displayModeController.mode;
  /** Quiet-mode turn pills expanded inline by the reader. */
  const [expandedQuietTurns, setExpandedQuietTurns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  /** Conversation artifacts & context meter sheet visibility plus local slash-command feedback. */
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [contextMeterOpen, setContextMeterOpen] = useState(false);
  const [slashNotice, setSlashNotice] = useState('');
  const cardSessionScope = `${vm.session?.executionNodeId ?? ''}:${vm.session?.id ?? ''}`;
  const entryCount = useRef(vm.entries.length);
  useEffect(() => {
    entryCount.current = vm.entries.length;
    watchedTools.current = new Set();
    setThinkingOverrides({});
    setExpandedQuietTurns(new Set());
    setArtifactsOpen(false);
    setContextMeterOpen(false);
    setSlashNotice('');
    setFollow(NATIVE_FOLLOW_LATEST);
  }, [cardSessionScope]);
  const live = vm.historyObservation.status === 'ready';
  useEffect(() => {
    nativeWatchTools(vm.rows, watchedTools.current, live);
  }, [vm.rows, live]);
  // The view state reads a new object each render; its content is what changes the list.
  const foldChoices = JSON.stringify(foldOpen);
  const pendingCommandId = vm.pendingText !== undefined ? vm.pending?.commandId : undefined;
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
  const {
    items,
    openFolds,
    workFoldLabels,
    streamingThinkingKeys,
    liveToolKeys,
    turnUsageByEntryKey,
    supersededCardKeys,
  } = useMemo(() => {
    const folds = new Map(
      vm.rows.flatMap((row) => (row.kind === 'work' ? [[row.key, row] as const] : [])),
    );
    const foldIsOpen = (key: number) =>
      resolveFoldOpenForMode(key, folds.get(key), watchedTools.current, foldOpen, displayMode);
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
  ]);
  const toggleThinking = useCallback((key: number, nextOpen: boolean) => {
    disclosed.current = true;
    setThinkingOverrides((current) => ({ ...current, [String(key)]: nextOpen }));
  }, []);
  const toggleQuietTurn = useCallback((turnKey: string) => {
    disclosed.current = true;
    setExpandedQuietTurns((current) => {
      const next = new Set(current);
      if (!next.delete(turnKey)) next.add(turnKey);
      return next;
    });
  }, []);
  useEffect(() => {
    const added = vm.entries.length - entryCount.current;
    entryCount.current = vm.entries.length;
    setFollow((current) => nativeFollowGrew(current, added));
  }, [vm.entries.length]);
  // Read at press time, so the cells' handlers stay the same objects and memoized cells hold.
  const latest = useRef({ openFolds, setFoldOpen, actions, onSelect });
  latest.current = { openFolds, setFoldOpen, actions, onSelect };
  const toggleFold = useCallback((key: number) => {
    disclosed.current = true;
    const { openFolds, setFoldOpen } = latest.current;
    setFoldOpen((current) => ({ ...current, [key]: !openFolds.has(key) }));
  }, []);
  const implementPlan = useCallback((plan: string) => {
    const { actions, onSelect } = latest.current;
    void actions.resume.implement(plan).then((session) => {
      if (session) onSelect(session);
    });
  }, []);
  const submitCard = useCallback(
    (cardKey: string, replyText: string, summary: string) =>
      latest.current.actions.submitCard(cardKey, replyText, summary),
    [],
  );
  const dismissCard = useCallback((cardKey: string) => {
    latest.current.actions.dismissCard(cardKey);
  }, []);
  const reportFollow = (state: NativeFollow) =>
    latest.current.actions.reportFollow({
      ...state,
      distanceFromEnd: distanceFromEnd(viewport.current.content),
    });
  useEffect(() => reportFollow(follow), [follow]);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement } = event.nativeEvent;
    // The content height comes only from onContentSizeChange. A scroll event carries the size from
    // when it was raised, and on Android one raised before the last size change can arrive after it.
    viewport.current = {
      ...viewport.current,
      offset: contentOffset.y,
      height: layoutMeasurement.height,
    };
    const distance = distanceFromEnd(viewport.current.content);
    if (autoScrolling.current) {
      // Following already; only arriving at the end ends the jump.
      if (!nativeAwayFromEnd(distance)) autoScrolling.current = false;
      reportFollow(follow);
      return;
    }
    const next = nativeFollowScrolled(follow, distance);
    reportFollow(next);
    setFollow((current) => nativeFollowScrolled(current, distance));
  };
  const delivery = nativeDeliveryLabel(vm.receipt);
  const generation = vm.session?.generation;
  const canAnswer = !!vm.session?.capabilities.questions;
  const canApprove = !!vm.session?.capabilities.approvals;
  const workFoldLabelsSignature = useMemo(
    () =>
      workFoldLabels.size === 0
        ? ''
        : [...workFoldLabels].map(([key, label]) => `${key}:${label}`).join('|'),
    [workFoldLabels],
  );
  const streamingThinkingSignature = useMemo(
    () => (streamingThinkingKeys.size === 0 ? '' : [...streamingThinkingKeys].join(',')),
    [streamingThinkingKeys],
  );
  const liveToolsSignature = useMemo(
    () => (liveToolKeys.size === 0 ? '' : [...liveToolKeys].join(',')),
    [liveToolKeys],
  );
  const turnUsageSignature = useMemo(
    () =>
      turnUsageByEntryKey.size === 0
        ? ''
        : [...turnUsageByEntryKey].map(([key, label]) => `${key}:${label}`).join('|'),
    [turnUsageByEntryKey],
  );
  const supersededCardsSignature = useMemo(
    () => (supersededCardKeys.size === 0 ? '' : [...supersededCardKeys].join(',')),
    [supersededCardKeys],
  );
  const listExtraData = useMemo(
    () => ({
      foldChoices,
      expandedQuietTurns,
      displayMode,
      workFoldLabelsSignature,
      streamingThinkingSignature,
      liveToolsSignature,
      thinkingOverrides,
      turnUsageSignature,
      supersededCardsSignature,
      cardSessionScope,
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
      generation,
      canAnswer,
      canApprove,
      onNavigateCard,
      onOpenMediaItem,
      gatewayUrl,
      artifactAuthHeaders,
    }),
    [
      foldChoices,
      expandedQuietTurns,
      displayMode,
      workFoldLabelsSignature,
      streamingThinkingSignature,
      liveToolsSignature,
      thinkingOverrides,
      turnUsageSignature,
      supersededCardsSignature,
      cardSessionScope,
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
      generation,
      canAnswer,
      canApprove,
      onNavigateCard,
      onOpenMediaItem,
      gatewayUrl,
      artifactAuthHeaders,
    ],
  );
  // Keep renderItem referentially stable across streaming tokens by reading fast-changing
  // lookup maps from a ref while signaling genuine cell-level state changes via listExtraData.
  const renderState = {
    openFolds,
    expandedQuietTurns,
    displayMode,
    workFoldLabels,
    streamingThinkingKeys,
    liveToolKeys,
    thinkingOverrides,
    turnUsageByEntryKey,
    supersededCardKeys,
    cardSessionScope,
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
    generation,
    canAnswer,
    canApprove,
    onNavigateCard,
    onOpenMediaItem,
    gatewayUrl,
    artifactAuthHeaders,
  };
  const renderStateRef = useRef(renderState);
  renderStateRef.current = renderState;
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<NativeTranscriptItem>) => {
      const current = renderStateRef.current;
      switch (item.kind) {
        case 'quiet-turn':
          return (
            <NativeQuietTurnCard
              turnKey={item.turnKey}
              label={item.label}
              streaming={item.streaming}
              open={current.expandedQuietTurns.has(item.turnKey)}
              onToggle={toggleQuietTurn}
            />
          );
        case 'work':
          return (
            <NativeWorkCard
              foldKey={item.key}
              label={current.workFoldLabels.get(item.key) ?? item.label}
              open={current.openFolds.has(item.key)}
              onToggle={toggleFold}
            />
          );
        case 'entry': {
          const implement = item.key === current.implementKey;
          const thinkingStreaming = current.streamingThinkingKeys.has(item.key);
          return (
            <NativeTimelineCard
              entry={item.entry}
              onDisclosure={disclose}
              planOpen={nativePlanOpen(item, watchedTools.current)}
              thinkingStreaming={thinkingStreaming}
              thinkingOpen={resolveThinkingOpenForMode(
                item.key,
                thinkingStreaming,
                current.thinkingOverrides,
                current.displayMode,
              )}
              onToggleThinking={toggleThinking}
              toolLive={current.liveToolKeys.has(item.key)}
              defaultToolExpanded={current.displayMode === 'verbose'}
              turnUsage={current.turnUsageByEntryKey.get(item.key)}
              implementing={implement && current.implementing}
              onImplement={implement ? implementPlan : undefined}
              workspace={current.workspace}
              turnDiffs={current.turnDiffs}
              attachmentPreviewUris={current.sentAttachmentPreviews}
              supersededCard={current.supersededCardKeys.has(item.key)}
              canSubmitCard={current.canSendInput}
              cardSessionScope={current.cardSessionScope}
              cardReceipts={current.cardReceipts}
              onSubmitCard={submitCard}
              onDismissCard={dismissCard}
              onNavigateCard={current.onNavigateCard}
              onOpenMediaItem={current.onOpenMediaItem}
              gatewayUrl={current.gatewayUrl}
              artifactAuthHeaders={current.artifactAuthHeaders}
            />
          );
        }
        case 'pending':
          return (
            <NativePendingMessageCard
              // Keyed: a recycled cell never keeps another message's state.
              key={item.commandId}
              text={current.pendingText ?? ''}
              attachments={current.pendingAttachments}
              attachmentPreviewUris={current.sentAttachmentPreviews}
              delivery={current.delivery}
              onDisclosure={disclose}
              steer={
                current.canSteerQueued
                  ? {
                      disabled: !current.writable || current.busy,
                      onPress: () => void latest.current.actions.stop(),
                    }
                  : undefined
              }
              edit={
                current.canEdit
                  ? {
                      disabled: !current.writable || current.busy,
                      onPress: () => void latest.current.actions.edit(),
                    }
                  : undefined
              }
            />
          );
        case 'request':
          return (
            <NativeRequestCard
              // Keyed: its answers in progress belong to this request only.
              key={nativeTranscriptItemKey(item)}
              event={item.event}
              attempted={current.responses.includes(item.event.request?.id ?? '')}
              disabled={
                !current.writable ||
                current.busy ||
                item.event.generation !== current.generation ||
                (item.event.type === 'question.requested'
                  ? !current.canAnswer
                  : !current.canApprove)
              }
              respond={(id, response) => void latest.current.actions.respond(id, response)}
            />
          );
      }
    },
    [disclose, dismissCard, implementPlan, submitCard, toggleFold, toggleQuietTurn, toggleThinking],
  );
  const jumpLabel = selected ? nativeFollowLabel(follow) : undefined;
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [captureSheetOpen, setCaptureSheetOpen] = useState(false);
  const pendingCaptureActionRef = useRef<
    { kind: 'live' } | { kind: 'frame'; frame: RecentRecipeFrame } | null
  >(null);
  const [annotatingAttachmentId, setAnnotatingAttachmentId] = useState<string | null>(null);
  const [annotatingRecipeFrame, setAnnotatingRecipeFrame] = useState<RecentRecipeFrame | null>(
    null,
  );
  const annotatingAttachment = useMemo(
    () =>
      annotatingAttachmentId
        ? (vm.attachments?.find((item) => item.attachmentId === annotatingAttachmentId) ?? null)
        : null,
    [annotatingAttachmentId, vm.attachments],
  );
  const annotatorTarget = useMemo<UniversalImageTarget | null>(() => {
    if (!annotatingAttachment) return null;
    const uri = resolveAttachmentImageUri(annotatingAttachment);
    if (!uri) return null;
    return { uri, label: annotatingAttachment.filename };
  }, [annotatingAttachment]);
  const recipeFrameTarget = useMemo<UniversalImageTarget | null>(() => {
    if (annotatingAttachment || !annotatingRecipeFrame) return null;
    return toUniversalTargetFromRecipeFrame(annotatingRecipeFrame, artifactAuthHeaders);
  }, [annotatingAttachment, annotatingRecipeFrame, artifactAuthHeaders]);
  const activeLiveCapture =
    annotatingAttachment || annotatingRecipeFrame ? null : (liveSlotCapture?.capture ?? null);
  const effectiveAnnotatorTarget = useMemo<UniversalImageTarget | null>(() => {
    if (annotatorTarget) return annotatorTarget;
    if (recipeFrameTarget) return recipeFrameTarget;
    if (!activeLiveCapture) return null;
    return toUniversalTargetFromLiveCapture(activeLiveCapture);
  }, [activeLiveCapture, annotatorTarget, recipeFrameTarget]);
  const handleApplyVisualFeedback = useCallback(
    (result: ImageAnnotatorModalResult) => {
      if (slashNotice) setSlashNotice('');
      actions.setDraft(appendVisualFeedbackToDraft(vm.draft, result.markdown));
      setAnnotatingAttachmentId(null);
      setAnnotatingRecipeFrame(null);
    },
    [actions, slashNotice, vm.draft],
  );
  const supportsImageAttachments = Boolean(
    vm.multimodal?.supported && vm.multimodal.kinds.includes('image'),
  );
  const attachmentSlotsFull =
    supportsImageAttachments && (vm.attachments?.length ?? 0) >= NATIVE_ATTACHMENT_MAX_COUNT;
  const canAttachLiveCaptureImage = supportsImageAttachments && !attachmentSlotsFull;
  const handleSendRecipeFrameFeedback = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      const frame = annotatingRecipeFrame;
      if (slashNotice) setSlashNotice('');
      let attachWarning = '';
      if (frame && supportsImageAttachments && !attachmentSlotsFull) {
        const loaded = await loadRecipeFrameAttachment(frame, artifactAuthHeaders);
        if (loaded.ok) {
          actions.addAttachment(loaded.payload, { deferUpload: true });
        } else {
          attachWarning = `Sent annotated coordinates (could not attach frame image: ${loaded.reason}).`;
        }
      }
      const nextDraft = appendVisualFeedbackToDraft(vm.draft, result.markdown);
      setAnnotatingRecipeFrame(null);
      await actions.send(undefined, nextDraft);
      if (attachWarning) {
        setSlashNotice(attachWarning);
      }
    },
    [
      actions,
      annotatingRecipeFrame,
      artifactAuthHeaders,
      attachmentSlotsFull,
      slashNotice,
      supportsImageAttachments,
      vm.draft,
    ],
  );
  const handleAddLiveCaptureToDraft = useCallback(
    (result: ImageAnnotatorModalResult) => {
      if (!activeLiveCapture || !liveSlotCapture) return;
      if (attachmentSlotsFull) {
        throw new Error(
          `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`,
        );
      }
      if (slashNotice) setSlashNotice('');
      if (canAttachLiveCaptureImage) {
        actions.addAttachment(toAttachmentPayloadFromLiveCapture(activeLiveCapture));
        liveSlotCapture.consumeCapture();
      } else {
        // Explicit text-only model flow ("Add notes to draft").
        liveSlotCapture.cancelCapture();
      }
      actions.setDraft(appendVisualFeedbackToDraft(vm.draft, result.markdown));
    },
    [
      actions,
      activeLiveCapture,
      attachmentSlotsFull,
      canAttachLiveCaptureImage,
      liveSlotCapture,
      slashNotice,
      vm.draft,
    ],
  );
  const handleSendLiveCapture = useCallback(
    async (result: ImageAnnotatorModalResult) => {
      if (!activeLiveCapture || !liveSlotCapture) return;
      if (attachmentSlotsFull) {
        throw new Error(
          `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`,
        );
      }
      if (slashNotice) setSlashNotice('');
      if (canAttachLiveCaptureImage) {
        actions.addAttachment(toAttachmentPayloadFromLiveCapture(activeLiveCapture), {
          deferUpload: true,
        });
        liveSlotCapture.consumeCapture();
      } else {
        // Explicit text-only model flow ("Send notes only").
        liveSlotCapture.cancelCapture();
      }
      const nextDraft = appendVisualFeedbackToDraft(vm.draft, result.markdown);
      await actions.send(undefined, nextDraft);
    },
    [
      actions,
      activeLiveCapture,
      attachmentSlotsFull,
      canAttachLiveCaptureImage,
      liveSlotCapture,
      slashNotice,
      vm.draft,
    ],
  );
  useEffect(() => {
    setAnnotatingAttachmentId(null);
    setAnnotatingRecipeFrame(null);
    setCaptureSheetOpen(false);
    pendingCaptureActionRef.current = null;
  }, [cardSessionScope]);
  const composerVisible = selected && !vm.resume.available;
  const composerEditable = vm.writable && !vm.busy && !vm.pending;
  const slashMatches = useMemo(
    () =>
      composerVisible && composerEditable ? matchSessionSlashCommands(vm.draft, vm.session) : [],
    [composerVisible, composerEditable, vm.draft, vm.session],
  );
  const localSlashReady = isLocalSessionSlashReady(vm.draft, vm.session);
  const handleSelectSlashCommand = useCallback(
    (spec: NativeSlashCommandSpec) => {
      const action = selectSessionSlashCommand(spec, vm.session);
      if (action.kind === 'set-display-mode') {
        displayModeController.setMode(action.mode);
        actions.setDraft('');
        setSlashNotice(action.notice);
      } else if (action.kind === 'update-draft') {
        actions.setDraft(action.draft);
        setSlashNotice(action.notice ?? '');
      }
    },
    [displayModeController, actions, vm.session],
  );
  const handleSend = useCallback(
    (delivery?: 'steer') => {
      const resolved = resolveCompanionSlashSend(vm.draft, vm.session);
      if (resolved.kind === 'set-display-mode') {
        displayModeController.setMode(resolved.mode);
        actions.setDraft('');
        setSlashNotice(resolved.notice);
        return;
      }
      if (resolved.kind === 'update-draft') {
        actions.setDraft(resolved.draft);
        setSlashNotice(resolved.notice ?? '');
        return;
      }
      if (resolved.kind === 'send-prompt' || resolved.kind === 'send-raw') {
        setSlashNotice(
          resolved.kind === 'send-prompt' && resolved.native ? 'Compacting context natively…' : '',
        );
        const text = resolved.kind === 'send-prompt' ? resolved.prompt : resolved.text;
        void actions.send(delivery, text, (raw) => raw);
        return;
      }
      setSlashNotice('');
      void actions.send(delivery);
    },
    [vm.draft, vm.session, displayModeController, actions],
  );
  const handleSelectArtifact = useCallback(
    (item: ConversationArtifactItem) => {
      setArtifactsOpen(false);
      const targetIndex = items.findIndex(
        (row) => row.kind === 'entry' && row.key === item.entryKey,
      );
      if (targetIndex >= 0) {
        try {
          void list.current?.scrollToIndex({
            index: targetIndex,
            animated: true,
            viewPosition: 0.25,
          });
        } catch {
          // Ignore scroll race when FlashList hasn't measured all rows yet.
        }
        return;
      }
      if (item.card.kind === 'media' && item.card.items[0] && onOpenMediaItem) {
        onOpenMediaItem(item.card.items[0]);
      } else if (item.card.kind === 'navigate' && item.card.links[0] && onNavigateCard) {
        onNavigateCard(item.card.links[0].target);
      }
    },
    [items, onOpenMediaItem, onNavigateCard],
  );
  const hasUploadingAttachments = Boolean(
    vm.attachments?.some((item) => item.status === 'uploading'),
  );
  const voiceDictation = useLocalVoiceDictation({
    sessionScope: cardSessionScope,
    draft: vm.draft,
    editable: composerVisible && composerEditable,
    composerVisible,
    canSendInput: vm.canSendInput,
    hasUploadingAttachments,
    attachModalOpen: attachOpen || captureSheetOpen || Boolean(effectiveAnnotatorTarget),
    focused: vm.focused,
    onApplyDraft: actions.setDraft,
    onAutoSendDraft: (nextDraft) => actions.send(undefined, nextDraft),
  });
  const attachDisabled =
    !composerEditable ||
    voiceDictation.active ||
    Boolean(liveSlotCapture?.capturing) ||
    !vm.multimodal?.supported ||
    (vm.attachments?.length ?? 0) >= NATIVE_ATTACHMENT_MAX_COUNT;
  const captureTriggerAction = useMemo(
    () =>
      decideCaptureTriggerAction({
        hasLiveSlot: Boolean(liveSlotCapture),
        recentFrames: recentRecipeFrames,
      }),
    [liveSlotCapture, recentRecipeFrames],
  );
  const liveCaptureBaseDisabled = Boolean(
    captureTriggerAction === 'unavailable' ||
    !vm.writable ||
    liveSlotCapture?.capturing ||
    !vm.connected ||
    voiceDictation.active,
  );
  const liveCaptureDisabled = liveCaptureBaseDisabled || attachOpen;
  const handleTriggerScreenCapture = useCallback(() => {
    if (captureTriggerAction === 'live-direct') {
      void liveSlotCapture?.captureNow();
      return;
    }
    if (captureTriggerAction === 'picker-sheet') {
      setCaptureSheetOpen(true);
    }
  }, [captureTriggerAction, liveSlotCapture]);
  const handleCaptureSheetDismiss = useCallback(() => {
    const pending = pendingCaptureActionRef.current;
    if (!pending) return;
    pendingCaptureActionRef.current = null;
    if (pending.kind === 'live') {
      void liveSlotCapture?.captureNow();
      return;
    }
    setAnnotatingRecipeFrame(pending.frame);
  }, [liveSlotCapture]);
  const recipeFrameSendDisabledReason = useMemo(() => {
    if (!annotatingRecipeFrame) return null;
    if (!vm.writable || !vm.canSendInput) {
      return 'Session cannot accept messages right now. Use Add to draft or Copy instead.';
    }
    if (vm.busy || vm.pending) {
      return 'Wait for the current send to finish, or use Add to draft.';
    }
    return null;
  }, [annotatingRecipeFrame, vm.busy, vm.canSendInput, vm.pending, vm.writable]);
  const liveCaptureSendDisabledReason = useMemo(() => {
    if (!activeLiveCapture) return null;
    if (attachmentSlotsFull) {
      return `Attachment limit (${NATIVE_ATTACHMENT_MAX_COUNT}) reached. Remove a draft attachment or use Copy.`;
    }
    if (!vm.writable || !vm.canSendInput) {
      return 'Session cannot accept messages right now. Use Add to draft or Copy instead.';
    }
    if (vm.busy || vm.pending) {
      return 'Wait for the current send to finish, or use Add to draft.';
    }
    if (hasUploadingAttachments) {
      return 'Wait for attachments to finish uploading, or use Add to draft.';
    }
    return null;
  }, [
    activeLiveCapture,
    attachmentSlotsFull,
    hasUploadingAttachments,
    vm.busy,
    vm.canSendInput,
    vm.pending,
    vm.writable,
  ]);
  const transcribingDictation = voiceDictation.phase === 'transcribing';
  const streaming = vm.session?.state === 'running';
  const quickAskConfig = useQuickAsksStore((s) => s.config);
  const resolvedQuickAsks = useMemo(
    () => (hideQuickAsks ? [] : resolveQuickAsksForContext(quickAskContext, quickAskConfig)),
    [hideQuickAsks, quickAskConfig, quickAskContext],
  );
  const quickSteerChips = useMemo(
    () =>
      hideQuickAsks
        ? []
        : buildQuickSteerChips({
            streaming,
            hasDraft: vm.draft.trim().length > 0,
            contextFillPercent: contextFill?.fillPercent ?? null,
            hasActiveRun: Boolean(vm.runProgress),
            canStop: vm.canStop,
            voiceActive: voiceDictation.active,
            disabled: !composerEditable || !vm.connected,
            quickAsks: resolvedQuickAsks,
          }),
    [
      hideQuickAsks,
      streaming,
      vm.draft,
      contextFill?.fillPercent,
      vm.runProgress,
      vm.canStop,
      voiceDictation.active,
      composerEditable,
      vm.connected,
      resolvedQuickAsks,
    ],
  );
  const handleSelectQuickSteerChip = useCallback(
    (chip: QuickSteerChip) => {
      if (chip.action.kind === 'stop') {
        void actions.stop();
        return;
      }
      if (slashNotice) setSlashNotice('');
      if (chip.action.kind === 'send') {
        if (vm.canSendInput && !vm.busy && !vm.pending && !streaming) {
          void actions.send(undefined, chip.action.text);
          return;
        }
        actions.setDraft(chip.action.text);
        draftInputRef.current?.focus();
        return;
      }
      actions.setDraft(chip.action.text);
      if (chip.action.focus) {
        draftInputRef.current?.focus();
      }
    },
    [actions, slashNotice, streaming, vm.busy, vm.canSendInput, vm.pending],
  );
  const handleVoiceMicPress = useCallback(() => {
    if (voiceDictation.active) {
      triggerSelectionHaptic();
    } else {
      triggerImpactLight();
    }
    voiceDictation.toggleDictation();
  }, [voiceDictation]);
  const handleVoiceMicLongPress = useCallback(() => {
    if (voiceDictation.active || voiceDictation.micButton.disabled) return;
    triggerImpactLight();
    voiceDictation.toggleDictation();
  }, [voiceDictation]);
  const handledVoiceTriggerSeqRef = useRef(0);
  useEffect(() => {
    if (!voiceTriggerSeq || voiceTriggerSeq <= handledVoiceTriggerSeqRef.current) return;
    if (!selected || !composerVisible || !composerEditable) return;
    if (voiceDictation.active) {
      handledVoiceTriggerSeqRef.current = voiceTriggerSeq;
      return;
    }
    if (voiceDictation.micButton.disabled) return;
    handledVoiceTriggerSeqRef.current = voiceTriggerSeq;
    triggerImpactLight();
    voiceDictation.toggleDictation();
  }, [composerEditable, composerVisible, selected, voiceDictation, voiceTriggerSeq]);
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
  const composer = useMemo(
    () =>
      resolveNativeComposerState({
        sessionState: vm.session?.state,
        draft: vm.draft,
        hasAttachments: (vm.attachments?.length ?? 0) > 0,
        canSend: vm.canSend,
        canSteer: vm.canSteer,
        canStop: vm.canStop,
        steerable: vm.steerable,
        nativeSteer: Boolean(vm.session?.capabilities.steer),
        interruptible: Boolean(vm.session?.capabilities.interrupt),
        sendLabel: vm.sendLabel,
      }),
    [
      vm.session?.state,
      vm.session?.capabilities.steer,
      vm.session?.capabilities.interrupt,
      vm.draft,
      vm.attachments?.length,
      vm.canSend,
      vm.canSteer,
      vm.canStop,
      vm.steerable,
      vm.sendLabel,
    ],
  );
  const sessionSummary = !vm.connected
    ? 'Offline'
    : vm.session
      ? `${vm.session.runner} · ${vm.session.model ?? 'Default model'}`
      : 'Conversation';
  const readOnlyNotice =
    !vm.writable && vm.connected ? (
      <Text testID="companion-native-read-only" style={styles.muted}>
        Read-only: no live input owner
      </Text>
    ) : null;
  const applyBottomSafeArea = bottomSafeArea ?? !embedded;
  return (
    <KeyboardAvoidingView
      testID="companion-screen-native"
      style={[
        styles.container,
        transparentBackground && styles.containerTransparent,
        { paddingBottom: applyBottomSafeArea ? insets.bottom : 0 },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      enabled={!disableKeyboardAvoiding}
      keyboardVerticalOffset={keyboardVerticalOffset ?? (embedded ? 90 : 100)}
    >
      <NativeConversationModals
        vm={vm}
        actions={actions}
        artifactsOpen={artifactsOpen}
        artifacts={artifacts}
        onCloseArtifacts={() => setArtifactsOpen(false)}
        onSelectArtifact={handleSelectArtifact}
        contextMeterOpen={contextMeterOpen}
        contextFill={contextFill}
        onCloseContextMeter={() => setContextMeterOpen(false)}
        onCompactContext={handleCompactContext}
        onNewSessionFromContext={handleNewSessionFromContext}
        showComposerModals={Boolean(selected && !vm.resume.available)}
        attachOpen={attachOpen}
        onCloseAttach={() => setAttachOpen(false)}
        onCaptureLiveScreen={
          captureTriggerAction !== 'unavailable' && !liveCaptureBaseDisabled
            ? handleTriggerScreenCapture
            : undefined
        }
        captureSheetOpen={captureSheetOpen}
        liveSlotCapture={liveSlotCapture}
        recentRecipeFrames={recentRecipeFrames}
        artifactAuthHeaders={artifactAuthHeaders}
        onCaptureLiveFromSheet={() => {
          setCaptureSheetOpen(false);
          if (Platform.OS === 'ios') pendingCaptureActionRef.current = { kind: 'live' };
          else void liveSlotCapture?.captureNow();
        }}
        onSelectRecipeFrameFromSheet={(frame) => {
          setCaptureSheetOpen(false);
          if (Platform.OS === 'ios') pendingCaptureActionRef.current = { kind: 'frame', frame };
          else setAnnotatingRecipeFrame(frame);
        }}
        onCloseCaptureSheet={() => {
          pendingCaptureActionRef.current = null;
          setCaptureSheetOpen(false);
        }}
        onDismissCaptureSheet={handleCaptureSheetDismiss}
        effectiveAnnotatorTarget={effectiveAnnotatorTarget}
        activeLiveCapture={Boolean(activeLiveCapture)}
        annotatingRecipeFrame={Boolean(annotatingRecipeFrame)}
        supportsImageAttachments={supportsImageAttachments}
        composerEditable={composerEditable}
        attachmentSlotsFull={attachmentSlotsFull}
        liveCaptureSendDisabledReason={liveCaptureSendDisabledReason}
        recipeFrameSendDisabledReason={recipeFrameSendDisabledReason}
        onSendLiveCapture={handleSendLiveCapture}
        onSendRecipeFrameFeedback={handleSendRecipeFrameFeedback}
        onApplyVisualFeedback={handleApplyVisualFeedback}
        onAddLiveCaptureToDraft={handleAddLiveCaptureToDraft}
        onCloseAnnotator={() => {
          if (annotatingAttachmentId) setAnnotatingAttachmentId(null);
          else if (annotatingRecipeFrame) setAnnotatingRecipeFrame(null);
          else liveSlotCapture?.cancelCapture();
        }}
      />
      {vm.historyNotice ? (
        <View testID="companion-native-history-notice" style={styles.historyNotice}>
          <Text numberOfLines={1} style={[styles.muted, { flex: 1 }]}>
            {vm.historyNotice}
          </Text>
          <Pressable
            testID="companion-native-history-open"
            accessibilityRole="button"
            style={styles.compactAction}
            onPress={() => void actions.readSaved()}
          >
            <Text style={styles.compactActionText}>Saved output</Text>
          </Pressable>
        </View>
      ) : null}
      {selected ? (
        <View
          testID="companion-native-header"
          style={[styles.compactHeader, transparentBackground && styles.compactHeaderTransparent]}
        >
          <View style={styles.compactHeaderTop}>
            <Text numberOfLines={1} style={styles.compactTitle}>
              {vm.workerLabel ??
                (vm.session?.name ? `${vm.session.name} · ${sessionSummary}` : sessionSummary)}
            </Text>
            <View style={styles.compactHeaderMeta}>
              {/* Kept while disconnected, with the last state and no clock, so the conversation never moves. */}
              {vm.session ? (
                <NativeSessionState
                  state={vm.session.state}
                  work={vm.connected ? vm.work : undefined}
                />
              ) : null}
              {vm.session && onToggleWatch ? (
                <Pressable
                  testID="companion-native-watch-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ selected: watched }}
                  accessibilityLabel={
                    watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'
                  }
                  hitSlop={6}
                  style={[styles.watchButton, watched && styles.watchButtonActive]}
                  onPress={() => {
                    triggerSelectionHaptic();
                    onToggleWatch();
                  }}
                >
                  <Ionicons
                    name={watched ? 'star' : 'star-outline'}
                    size={13}
                    color={watched ? colors.statusWarn : colors.textSecondary}
                  />
                </Pressable>
              ) : null}
              {vm.connected && (vm.historyObservation.error || vm.inventoryObservation.error) ? (
                <Pressable
                  testID="companion-native-refresh"
                  accessibilityRole="button"
                  style={styles.compactAction}
                  onPress={() => void actions.refresh()}
                >
                  <Text style={styles.compactActionText}>Retry</Text>
                </Pressable>
              ) : null}
              {vm.connected && vm.runObservation?.error ? (
                <Pressable
                  testID="companion-native-run-retry"
                  accessibilityRole="button"
                  style={styles.compactAction}
                  onPress={() => void actions.retryRun()}
                >
                  <Text style={styles.compactActionText}>Retry run</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
          {vm.session ? (
            <View style={styles.headerControlsRow}>
              <Pressable
                testID="companion-native-display-mode-toggle"
                accessibilityRole="button"
                accessibilityLabel={`Display mode: ${nativeDisplayModeLabel(displayMode)}. Tap to cycle.`}
                style={[
                  styles.displayModePill,
                  displayMode === 'quiet' && styles.displayModePillQuiet,
                  displayMode === 'verbose' && styles.displayModePillVerbose,
                ]}
                onPress={displayModeController.cycleMode}
              >
                <View
                  style={[
                    styles.displayModeDot,
                    displayMode === 'quiet' && styles.displayModeDotQuiet,
                    displayMode === 'verbose' && styles.displayModeDotVerbose,
                  ]}
                />
                <Text style={styles.displayModePillText}>
                  {nativeDisplayModeLabel(displayMode)}
                </Text>
              </Pressable>
              {artifactCount > 0 ? (
                <Pressable
                  testID="companion-native-artifacts-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={`Artifacts (${artifactCount})`}
                  style={styles.artifactsBadge}
                  onPress={() => setArtifactsOpen(true)}
                >
                  <Text style={styles.artifactsBadgeText}>Artifacts ({artifactCount})</Text>
                </Pressable>
              ) : null}
              {contextFill ? (
                <NativeContextFillPill
                  metrics={contextFill}
                  onPress={() => setContextMeterOpen(true)}
                />
              ) : null}
            </View>
          ) : null}
          {vm.session ? (
            <Text
              selectable
              numberOfLines={1}
              ellipsizeMode="middle"
              testID="companion-native-identity"
              style={styles.identityLine}
            >
              {vm.workerLabel
                ? `${sessionSummary} · ${vm.session.executionNodeId} · ${vm.session.id}`
                : `${vm.session.executionNodeId} · ${vm.session.id}`}
            </Text>
          ) : null}
          {vm.error ? (
            <Text testID="companion-native-error" style={styles.error}>
              {vm.error}
            </Text>
          ) : null}
        </View>
      ) : (
        <View style={styles.launcherHeader}>
          <View style={styles.compactHeaderTop}>
            <Text style={styles.heading}>Native conversations</Text>
            {vm.connected && vm.inventoryObservation.error ? (
              <Pressable
                testID="companion-native-refresh"
                accessibilityRole="button"
                style={styles.compactAction}
                onPress={() => void actions.refresh()}
              >
                <Text style={styles.compactActionText}>Retry</Text>
              </Pressable>
            ) : null}
          </View>
          <Text style={styles.muted}>
            {!vm.connected ? 'Offline' : 'Start a conversation or continue an existing one.'}
          </Text>
          {vm.error ? (
            <Text testID="companion-native-error" style={styles.error}>
              {vm.error}
            </Text>
          ) : null}
        </View>
      )}
      {readObservations.length > 0 ? (
        <ResourceReadStatus observations={readObservations} collapseWhenIdle />
      ) : null}
      {selected && vm.runProgress && !hideRunProgressStrip ? (
        <NativeRunProgressStrip
          progress={vm.runProgress}
          error={vm.runProgressError}
          stale={vm.runProgressStale}
          onRetry={vm.connected && vm.runProgressError ? () => void actions.retryRun() : undefined}
        />
      ) : null}
      <View style={styles.timeline}>
        {!selected ? (
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <NativeSessionSetup
              viewModel={vm.creation}
              actions={actions.creation}
              onCreate={(prompt) => {
                void actions.creation.create(prompt).then((session) => {
                  if (session) onSelect(session);
                });
              }}
            />
            {vm.unavailable.length ? (
              <View>
                <Pressable
                  testID="companion-native-unavailable-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: showUnavailable }}
                  style={styles.button}
                  onPress={() => setShowUnavailable((value) => !value)}
                >
                  <Text style={styles.buttonText}>
                    {showUnavailable ? 'Hide' : 'Show'} unavailable nodes ({vm.unavailable.length})
                  </Text>
                </Pressable>
                {showUnavailable
                  ? vm.unavailable.map((value, index) => (
                      <Text
                        testID={`companion-native-unavailable-detail-${index}`}
                        style={styles.muted}
                        key={value}
                      >
                        {value}
                      </Text>
                    ))
                  : null}
              </View>
            ) : null}
            {copilotIdentityPending && vm.sessions.length > 0 ? (
              <Text testID="companion-native-copilot-checking" style={styles.muted}>
                Checking Co-Pilot session…
              </Text>
            ) : null}
            {vm.sessions.map((session) => {
              const isCopilot = isCopilotNativeSession(
                session,
                copilotNativeSession ? { nativeSession: copilotNativeSession } : null,
              );
              return (
                <Pressable
                  accessibilityRole="button"
                  key={`${session.executionNodeId}:${session.id}`}
                  testID={`companion-native-session-${session.id}`}
                  disabled={copilotIdentityPending}
                  style={[
                    styles.card,
                    isCopilot && styles.copilotSessionCard,
                    copilotIdentityPending && styles.disabled,
                  ]}
                  onPress={() => {
                    if (copilotIdentityPending) return;
                    if (isCopilot && onOpenCopilot) {
                      onOpenCopilot();
                      return;
                    }
                    onSelect(session);
                  }}
                >
                  <View style={styles.cardHeaderRow}>
                    <Text style={[styles.heading, styles.sessionCardTitle]}>
                      {session.name ? `${session.name} · ` : ''}
                      {session.runner} · {session.observedModel ?? session.model ?? 'Default model'}
                    </Text>
                    {isCopilot ? (
                      <View
                        testID={`companion-native-session-copilot-badge-${session.id}`}
                        style={styles.copilotPill}
                      >
                        <Text style={styles.copilotPillText}>Co-Pilot</Text>
                      </View>
                    ) : null}
                  </View>
                  {isCopilot ? (
                    <Text
                      testID={`companion-native-session-copilot-hint-${session.id}`}
                      style={styles.copilotHint}
                    >
                      Managed by Co-Pilot tab · Tap to open in Co-Pilot
                    </Text>
                  ) : null}
                  <Text style={styles.text}>
                    {session.state} · {session.executionNodeId}
                  </Text>
                  <Text selectable style={styles.muted}>
                    {session.cwd}
                  </Text>
                  <Text style={styles.muted}>{session.id}</Text>
                </Pressable>
              );
            })}
            {vm.ready && !vm.sessions.length ? (
              <Text style={styles.muted}>
                No conversations found. Choose a workspace and runner to start one.
              </Text>
            ) : null}
          </ScrollView>
        ) : (
          // FlashList v2 measures its rows itself: no estimated item size.
          <FlashList
            ref={list}
            testID="companion-native-transcript"
            data={items}
            extraData={listExtraData}
            renderItem={renderItem}
            keyExtractor={nativeTranscriptItemKey}
            getItemType={nativeTranscriptItemType}
            ItemSeparatorComponent={NativeTranscriptGap}
            contentContainerStyle={styles.list}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={
              vm.session?.profileId ? (
                <View style={styles.listHeader}>
                  <Text testID="companion-native-session-profile" style={styles.muted}>
                    Configuration: {vm.session.profileId}
                  </Text>
                </View>
              ) : null
            }
            onLayout={(event) => {
              viewport.current.height = event.nativeEvent.layout.height;
            }}
            onScroll={onScroll}
            onScrollBeginDrag={() => {
              autoScrolling.current = false;
            }}
            // The momentum's final offset, through the same follow rules as a scroll event: Android
            // can drop the last scroll event of a fling (scrollEventThrottle), and the reader would
            // otherwise stay marked away after flinging back to the end.
            onMomentumScrollEnd={onScroll}
            scrollEventThrottle={100}
            onContentSizeChange={(_, height) => {
              viewport.current.content = height;
              // Content can grow with no scroll event: the proof reads the distance it left.
              reportFollow(follow);
              // Already at the end: no jump is under way.
              if (!nativeAwayFromEnd(distanceFromEnd(height))) autoScrolling.current = false;
              if (disclosed.current) {
                // Keep the reader's place; follow again only if the end is still in view.
                disclosed.current = false;
                const distance = distanceFromEnd(height);
                setFollow((current) => nativeFollowScrolled(current, distance));
              } else if (follow.following) {
                scrollToLatest(height);
              }
            }}
          />
        )}
        <NativeJumpLatestPill
          label={jumpLabel}
          onPress={() => {
            setFollow(NATIVE_FOLLOW_LATEST);
            // Instant, like Command Center: an animated scroll reports positions short of the end.
            scrollToLatest(viewport.current.content);
          }}
        />
      </View>
      {selected && vm.resume.available ? (
        <View
          testID="companion-native-resume-footer"
          style={[styles.composer, transparentBackground && styles.composerTransparent]}
        >
          {readOnlyNotice}
          <NativeProfilePicker
            viewModel={vm.resume.profiles}
            actions={actions.resume.profiles}
            disabled={vm.resume.busy}
            locked
          />
          <Pressable
            testID="companion-native-resume"
            accessibilityRole="button"
            style={styles.button}
            accessibilityState={{ disabled: !vm.resume.ready }}
            disabled={!vm.resume.ready}
            onPress={() => {
              void actions.resume.resume().then((session) => {
                if (session) onSelect(session);
              });
            }}
          >
            <Text style={styles.buttonText}>
              {vm.resume.busy ? 'Resuming…' : 'Resume conversation'}
            </Text>
          </Pressable>
        </View>
      ) : selected ? (
        <View style={[styles.composer, transparentBackground && styles.composerTransparent]}>
          {readOnlyNotice}
          {vm.pending ? (
            <View style={styles.pendingRow}>
              <Text testID="companion-native-delivery" style={[styles.muted, { flex: 1 }]}>
                {nativeDeliveryLabel(vm.receipt)}
              </Text>
              {vm.canRetry ? (
                <Pressable
                  testID="companion-native-retry"
                  accessibilityRole="button"
                  disabled={!vm.writable || vm.busy}
                  style={styles.compactAction}
                  onPress={() => void actions.retry()}
                >
                  <Text style={styles.compactActionText}>Retry</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {composer.showInterruptUnavailableNote ? (
            <Text testID="companion-native-interrupt-unavailable" style={styles.composerNote}>
              Interruption unavailable for this session.
            </Text>
          ) : null}
          {vm.attachments?.length ? (
            <NativeAttachmentPreviewStrip
              attachments={vm.attachments}
              onRemove={actions.removeAttachment}
              onRetry={actions.retryAttachment}
              onAnnotate={
                composerEditable
                  ? (attachment) => setAnnotatingAttachmentId(attachment.attachmentId)
                  : undefined
              }
            />
          ) : null}
          {vm.multimodal && !vm.multimodal.supported && vm.session ? (
            <Text testID="companion-native-attach-unsupported" style={styles.composerNote}>
              {vm.multimodal.reason ?? 'Attachments unavailable for this model.'}
            </Text>
          ) : null}
          {liveSlotCapture?.unavailableReason ? (
            <View testID="companion-native-capture-error" style={styles.composerCaptureErrorBanner}>
              <Text style={styles.composerCaptureErrorText}>
                {liveSlotCapture.unavailableReason}
              </Text>
              {!attachDisabled ? (
                <Pressable
                  testID="companion-native-capture-error-pick-photo"
                  accessibilityRole="button"
                  accessibilityLabel="Pick photo instead"
                  style={styles.composerCaptureErrorAction}
                  onPress={() => {
                    liveSlotCapture.dismissError();
                    setAttachOpen(true);
                  }}
                >
                  <Text style={styles.composerCaptureErrorActionText}>Pick photo</Text>
                </Pressable>
              ) : null}
              {onOpenSlotEvidence ? (
                <Pressable
                  testID="companion-native-capture-error-evidence"
                  accessibilityRole="button"
                  accessibilityLabel="Open slot evidence"
                  style={styles.composerCaptureErrorAction}
                  onPress={() => {
                    liveSlotCapture.dismissError();
                    onOpenSlotEvidence();
                  }}
                >
                  <Text style={styles.composerCaptureErrorActionText}>Evidence</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID="companion-native-capture-error-dismiss"
                accessibilityRole="button"
                accessibilityLabel="Dismiss screenshot error"
                style={styles.composerCaptureErrorDismiss}
                onPress={liveSlotCapture.dismissError}
              >
                <Text style={styles.composerCaptureErrorDismissText}>×</Text>
              </Pressable>
            </View>
          ) : null}
          {slashMatches.length > 0 ? (
            <NativeSlashCommandBar
              matches={slashMatches}
              currentMode={displayMode}
              onSelect={handleSelectSlashCommand}
            />
          ) : null}
          {slashNotice ? (
            <Text testID="companion-native-slash-notice" style={styles.slashNotice}>
              {slashNotice}
            </Text>
          ) : null}
          <NativeLiveActivityPill
            streaming={streaming}
            connected={vm.connected}
            work={vm.work}
            activeStepLabel={vm.runProgress?.activeStepLabel ?? null}
            awayFromLatest={!follow.following}
            onJumpLatest={handleJumpToLatest}
          />
          <NativeQuickSteerBar
            chips={quickSteerChips}
            onSelect={handleSelectQuickSteerChip}
            onConfigureQuickAsks={hideQuickAsks ? undefined : onOpenQuickAsksSettings}
            showConfigureWhenEmpty={
              !hideQuickAsks &&
              composerEditable &&
              vm.connected &&
              !vm.draft.trim() &&
              !voiceDictation.active
            }
          />
          {voiceDictation.showBar ? (
            <NativeVoiceDictationBar
              phase={voiceDictation.phase}
              statusMessage={voiceDictation.statusMessage}
              permissionBlocked={voiceDictation.permissionBlocked}
              downloadProgress={voiceDictation.downloadProgress}
              canDownloadInline={voiceDictation.canDownloadInline}
              elapsedMs={voiceDictation.elapsedMs}
              waveformBars={voiceDictation.waveformBars}
              canStopAndSend={voiceDictation.canStopAndSend}
              onStopToDraft={voiceDictation.stopToDraft}
              onStopAndSend={voiceDictation.stopAndSend}
              onCancel={voiceDictation.cancelDictation}
              onDownloadModel={voiceDictation.downloadVoiceModel}
              onDismiss={voiceDictation.dismissStatus}
              onOpenVoiceSettings={onOpenVoiceSettings}
            />
          ) : null}
          <View style={styles.composerRow}>
            <Pressable
              testID="companion-native-attach-button"
              accessibilityRole="button"
              accessibilityLabel={
                vm.multimodal?.supported
                  ? `Attach file (${nativeMultimodalSummary(vm.multimodal)})`
                  : (vm.multimodal?.reason ?? 'Attachments unavailable')
              }
              disabled={attachDisabled}
              style={[styles.composerAttachButton, attachDisabled && styles.disabled]}
              onPress={() => setAttachOpen(true)}
            >
              <Text style={styles.composerAttachButtonText}>+</Text>
            </Pressable>
            {captureTriggerAction !== 'unavailable' ? (
              <ScalePressable
                testID="companion-native-capture-screen-button"
                accessibilityRole="button"
                accessibilityLabel={
                  liveSlotCapture?.capturing
                    ? 'Capturing live slot screen'
                    : recentRecipeFrames.length > 0
                      ? 'Capture live app screen or annotate recipe frame'
                      : 'Capture live slot screen'
                }
                accessibilityState={{
                  disabled: liveCaptureDisabled,
                  busy: Boolean(liveSlotCapture?.capturing),
                }}
                haptic="selection"
                scaleTo={0.94}
                disabled={liveCaptureDisabled}
                style={[styles.composerCapturePill, liveCaptureDisabled && styles.disabled]}
                onPress={handleTriggerScreenCapture}
              >
                {liveSlotCapture?.capturing ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Ionicons name="scan-outline" size={16} color={colors.accent} />
                )}
                <Text style={styles.composerCapturePillText}>Screen</Text>
              </ScalePressable>
            ) : null}
            <TextInput
              ref={draftInputRef}
              testID="companion-native-draft"
              accessibilityLabel="Message to agent"
              multiline
              scrollEnabled
              textAlignVertical="top"
              placeholder={composer.placeholder}
              placeholderTextColor={colors.textMuted}
              style={styles.input}
              editable={composerEditable && voiceDictation.phase !== 'transcribing'}
              value={vm.draft}
              onChangeText={(value) => {
                if (slashNotice) setSlashNotice('');
                actions.setDraft(value);
              }}
              onBlur={() => void actions.saveDraft()}
            />
            <ScalePressable
              testID="companion-native-voice-dictate"
              accessibilityRole="button"
              accessibilityLabel={voiceDictation.micButton.accessibilityLabel}
              accessibilityHint={
                voiceDictation.micButton.accessibilityHint ??
                'Tap to toggle or press and hold to start dictation'
              }
              accessibilityState={{
                disabled: voiceDictation.micButton.disabled,
                selected: voiceDictation.micButton.active,
              }}
              disabled={voiceDictation.micButton.disabled}
              scaleTo={0.94}
              style={[
                styles.composerMicButton,
                voiceDictation.micButton.active && styles.composerMicButtonActive,
                voiceDictation.micButton.needsSetup && styles.composerMicButtonSetup,
                voiceDictation.micButton.disabled && styles.disabled,
              ]}
              onPress={handleVoiceMicPress}
              onLongPress={handleVoiceMicLongPress}
              delayLongPress={250}
            >
              <Ionicons
                name={
                  voiceDictation.micButton.active
                    ? 'stop'
                    : voiceDictation.micButton.busy
                      ? 'ellipsis-horizontal'
                      : 'mic-outline'
                }
                size={18}
                color={
                  voiceDictation.micButton.active
                    ? '#fff'
                    : voiceDictation.micButton.needsSetup
                      ? colors.statusWarn
                      : colors.accent
                }
              />
            </ScalePressable>
            <View style={styles.composerActions}>
              {composer.secondaryAction ? (
                <Pressable
                  testID={composer.secondaryAction.testID}
                  accessibilityRole="button"
                  accessibilityLabel={composer.secondaryAction.accessibilityLabel}
                  disabled={composer.secondaryAction.disabled || transcribingDictation}
                  style={[
                    styles.composerSecondaryButton,
                    (composer.secondaryAction.disabled || transcribingDictation) && styles.disabled,
                  ]}
                  onPress={() => handleSend(composer.secondaryAction?.delivery)}
                >
                  <Text style={styles.composerSecondaryButtonText}>
                    {composer.secondaryAction.label}
                  </Text>
                </Pressable>
              ) : null}
              {composer.primaryAction ? (
                <Pressable
                  testID={composer.primaryAction.testID}
                  accessibilityRole="button"
                  accessibilityLabel={composer.primaryAction.accessibilityLabel}
                  accessibilityHint={composer.primaryAction.accessibilityHint}
                  disabled={
                    (!localSlashReady && composer.primaryAction.disabled) || transcribingDictation
                  }
                  style={[
                    styles.composerPrimaryButton,
                    composer.primaryAction.kind === 'steer' && styles.composerSteerButton,
                    ((!localSlashReady && composer.primaryAction.disabled) ||
                      transcribingDictation) &&
                      styles.disabled,
                  ]}
                  onPress={() => handleSend(composer.primaryAction?.delivery)}
                >
                  <Text
                    style={[
                      styles.composerPrimaryButtonText,
                      composer.primaryAction.kind === 'steer' && styles.composerSteerButtonText,
                    ]}
                  >
                    {composer.primaryAction.label}
                  </Text>
                </Pressable>
              ) : null}
              {composer.stopAction ? (
                <Pressable
                  testID={composer.stopAction.testID}
                  accessibilityRole="button"
                  accessibilityLabel={composer.stopAction.accessibilityLabel}
                  disabled={composer.stopAction.disabled}
                  style={[
                    styles.composerStopButton,
                    composer.stopAction.compactIconOnly && styles.composerStopButtonIconOnly,
                    composer.stopAction.disabled && styles.disabled,
                  ]}
                  onPress={() => void actions.stop()}
                >
                  <View style={styles.stopSquare} />
                  {!composer.stopAction.compactIconOnly ? (
                    <Text style={styles.composerStopButtonText}>Stop</Text>
                  ) : null}
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

/** The space between conversation cells: the list has no gap of its own. */
function NativeTranscriptGap() {
  return <View style={styles.gap} />;
}
