import { Ionicons } from '@expo/vector-icons';
import { FlashList, type FlashListRef, type ListRenderItemInfo } from '@shopify/flash-list';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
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
  type CopilotArtifactsGetResult,
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type InteractiveVisualCard,
  NATIVE_ATTACHMENT_MAX_COUNT,
  nativeMultimodalSummary,
  type NativeSessionInfo,
  type NativeSessionTargetParams,
  type PersistedChatArtifactSummary,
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
  nativeTimeline,
  nativeWatchTools,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useViewChoice } from '../../components/view-state';
import type { ArtifactHttpHeaders } from '../../lib/artifact-url';
import {
  type ConversationArtifactItem,
  extractConversationArtifacts,
  mergeConversationArtifacts,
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
  buildCompactSlashPrompt,
  dispatchSlashCommand,
  matchSlashCommandQuery,
  type NativeSlashCommandSpec,
  selectSlashCommandItem,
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
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';
import {
  ImageAnnotatorModal,
  type ImageAnnotatorModalResult,
} from '../visual-review/components/ImageAnnotatorModal';

import { NativeArtifactsSheet } from './components/NativeArtifactsSheet';
import {
  NativeAttachmentPickerModal,
  NativeAttachmentPreviewStrip,
} from './components/NativeAttachmentBar';
import {
  NativeContextFillPill,
  NativeContextMeterSheet,
} from './components/NativeContextMeterSheet';
import { NativeProfilePicker } from './components/NativeProfilePicker';
import { NativeQuietTurnCard } from './components/NativeQuietTurnCard';
import { NativeRequestCard } from './components/NativeRequestCard';
import { NativeRunProgressStrip } from './components/NativeRunProgressStrip';
import { NativeSessionSetup } from './components/NativeSessionSetup';
import { NativeSessionState } from './components/NativeSessionState';
import { NativeSlashCommandBar } from './components/NativeSlashCommandBar';
import { NativePendingMessageCard, NativeTimelineCard } from './components/NativeTimelineCard';
import { NativeVisualCard, StandaloneHtmlArtifactModal } from './components/NativeVisualCard';
import { NativeVoiceDictationBar } from './components/NativeVoiceDictationBar';
import { NativeWorkCard } from './components/NativeWorkCard';
import { nativeStyles as styles } from './styles/native-conversation.styles';
import { useLocalVoiceDictation } from './use-local-voice-dictation';
import type { useNativeConversationController } from './use-native-conversation-controller';
import { useNativeDisplayMode } from './use-native-display-mode';

type Screen = ReturnType<typeof useNativeConversationController>;
export function NativeConversationScreen({
  viewModel: vm,
  actions,
  selected,
  embedded = false,
  bottomSafeArea,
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
  onNewSessionHere,
  liveSlotCapture,
  onOpenSlotEvidence,
  persistedArtifacts = [],
  loadingPersistedArtifacts = false,
  onRefreshPersistedArtifacts,
  onLoadPersistedArtifact,
}: Screen & {
  selected: boolean;
  embedded?: boolean;
  bottomSafeArea?: boolean;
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
  onNewSessionHere?: () => void;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  onOpenSlotEvidence?: () => void;
  persistedArtifacts?: readonly PersistedChatArtifactSummary[];
  loadingPersistedArtifacts?: boolean;
  onRefreshPersistedArtifacts?: () => void;
  onLoadPersistedArtifact?: (id: string) => Promise<CopilotArtifactsGetResult>;
}) {
  const insets = useSafeAreaInsets();
  const list = useRef<FlashListRef<NativeTranscriptItem>>(null);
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
  const scrollToLatest = (contentHeight: number) => {
    autoScrolling.current = nativeAwayFromEnd(distanceFromEnd(contentHeight));
    void list.current?.scrollToEnd({ animated: false });
  };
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
  const [artifactPreview, setArtifactPreview] = useState<
    | {
        kind: 'visual';
        card: InteractiveVisualCard;
        cardKey: string;
        sessionItem?: ConversationArtifactItem;
      }
    | {
        kind: 'html';
        id: string;
        title: string;
        summary?: string;
        html: string;
        loading: boolean;
        error?: string;
      }
    | null
  >(null);
  const artifactPreviewReqRef = useRef(0);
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
    artifactPreviewReqRef.current += 1;
    setArtifactPreview(null);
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
  const artifacts = useMemo(
    () =>
      extractConversationArtifacts(vm.entries, {
        sessionScope: cardSessionScope,
        cardReceipts: vm.cardReceipts,
      }),
    [vm.entries, cardSessionScope, vm.cardReceipts],
  );
  const mergedArtifacts = useMemo(
    () => mergeConversationArtifacts(artifacts, persistedArtifacts, vm.session?.id),
    [artifacts, persistedArtifacts, vm.session?.id],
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
    void actions.sendText(buildCompactSlashPrompt(''));
  }, [actions]);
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
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<NativeTranscriptItem>) => {
      switch (item.kind) {
        case 'quiet-turn':
          return (
            <NativeQuietTurnCard
              turnKey={item.turnKey}
              label={item.label}
              streaming={item.streaming}
              open={expandedQuietTurns.has(item.turnKey)}
              onToggle={toggleQuietTurn}
            />
          );
        case 'work':
          return (
            <NativeWorkCard
              foldKey={item.key}
              label={workFoldLabels.get(item.key) ?? item.label}
              open={openFolds.has(item.key)}
              onToggle={toggleFold}
            />
          );
        case 'entry': {
          const implement = item.key === vm.implementKey;
          const thinkingStreaming = streamingThinkingKeys.has(item.key);
          return (
            <NativeTimelineCard
              entry={item.entry}
              onDisclosure={disclose}
              planOpen={nativePlanOpen(item, watchedTools.current)}
              thinkingStreaming={thinkingStreaming}
              thinkingOpen={resolveThinkingOpenForMode(
                item.key,
                thinkingStreaming,
                thinkingOverrides,
                displayMode,
              )}
              onToggleThinking={toggleThinking}
              toolLive={liveToolKeys.has(item.key)}
              defaultToolExpanded={displayMode === 'verbose'}
              turnUsage={turnUsageByEntryKey.get(item.key)}
              implementing={implement && vm.implementing}
              onImplement={implement ? implementPlan : undefined}
              workspace={vm.workspace}
              turnDiffs={vm.turnDiffs}
              attachmentPreviewUris={vm.sentAttachmentPreviews}
              supersededCard={supersededCardKeys.has(item.key)}
              canSubmitCard={vm.canSendInput}
              cardSessionScope={cardSessionScope}
              cardReceipts={vm.cardReceipts}
              onSubmitCard={submitCard}
              onDismissCard={dismissCard}
              onNavigateCard={onNavigateCard}
              onOpenMediaItem={onOpenMediaItem}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
            />
          );
        }
        case 'pending':
          return (
            <NativePendingMessageCard
              // Keyed: a recycled cell never keeps another message's state.
              key={item.commandId}
              text={vm.pendingText ?? ''}
              attachments={vm.pendingAttachments}
              attachmentPreviewUris={vm.sentAttachmentPreviews}
              delivery={delivery}
              onDisclosure={disclose}
              steer={
                vm.canSteerQueued
                  ? {
                      disabled: !vm.writable || vm.busy,
                      onPress: () => void latest.current.actions.stop(),
                    }
                  : undefined
              }
              edit={
                vm.canEdit
                  ? {
                      disabled: !vm.writable || vm.busy,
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
              attempted={vm.responses.includes(item.event.request?.id ?? '')}
              disabled={
                !vm.writable ||
                vm.busy ||
                item.event.generation !== generation ||
                (item.event.type === 'question.requested' ? !canAnswer : !canApprove)
              }
              respond={(id, response) => void latest.current.actions.respond(id, response)}
            />
          );
      }
    },
    [
      openFolds,
      expandedQuietTurns,
      toggleQuietTurn,
      displayMode,
      workFoldLabels,
      streamingThinkingKeys,
      liveToolKeys,
      thinkingOverrides,
      toggleThinking,
      turnUsageByEntryKey,
      supersededCardKeys,
      cardSessionScope,
      vm.cardReceipts,
      submitCard,
      dismissCard,
      onNavigateCard,
      onOpenMediaItem,
      gatewayUrl,
      artifactAuthHeaders,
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
    ],
  );
  const jumpLabel = selected ? nativeFollowLabel(follow) : undefined;
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [annotatingAttachmentId, setAnnotatingAttachmentId] = useState<string | null>(null);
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
  const activeLiveCapture = annotatingAttachment ? null : (liveSlotCapture?.capture ?? null);
  const effectiveAnnotatorTarget = useMemo<UniversalImageTarget | null>(() => {
    if (annotatorTarget) return annotatorTarget;
    if (!activeLiveCapture) return null;
    return toUniversalTargetFromLiveCapture(activeLiveCapture);
  }, [activeLiveCapture, annotatorTarget]);
  const handleApplyVisualFeedback = useCallback(
    (result: ImageAnnotatorModalResult) => {
      if (slashNotice) setSlashNotice('');
      actions.setDraft(appendVisualFeedbackToDraft(vm.draft, result.markdown));
      setAnnotatingAttachmentId(null);
    },
    [actions, slashNotice, vm.draft],
  );
  const supportsImageAttachments = Boolean(
    vm.multimodal?.supported && vm.multimodal.kinds.includes('image'),
  );
  const attachmentSlotsFull =
    supportsImageAttachments && (vm.attachments?.length ?? 0) >= NATIVE_ATTACHMENT_MAX_COUNT;
  const canAttachLiveCaptureImage = supportsImageAttachments && !attachmentSlotsFull;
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
  }, [cardSessionScope]);
  const composerVisible = selected && !vm.resume.available;
  const composerEditable = vm.writable && !vm.busy && !vm.pending;
  const slashMatches = useMemo(
    () => (composerVisible && composerEditable ? matchSlashCommandQuery(vm.draft) : []),
    [composerVisible, composerEditable, vm.draft],
  );
  const localSlashReady = useMemo(
    () => Boolean(vm.draft.trim()) && dispatchSlashCommand(vm.draft).kind === 'set-display-mode',
    [vm.draft],
  );
  const handleSelectSlashCommand = useCallback(
    (spec: NativeSlashCommandSpec) => {
      const action = selectSlashCommandItem(spec);
      if (action.kind === 'set-display-mode') {
        displayModeController.setMode(action.mode);
        actions.setDraft('');
        setSlashNotice(action.notice);
      } else if (action.kind === 'update-draft') {
        actions.setDraft(action.draft);
        setSlashNotice(action.notice ?? '');
      }
    },
    [displayModeController, actions],
  );
  const handleSend = useCallback(
    (delivery?: 'steer') => {
      if (vm.draft.trim()) {
        const slash = dispatchSlashCommand(vm.draft);
        if (slash.kind === 'set-display-mode') {
          displayModeController.setMode(slash.mode);
          actions.setDraft('');
          setSlashNotice(slash.notice);
          return;
        }
        if (slash.kind === 'update-draft') {
          actions.setDraft(slash.draft);
          setSlashNotice(slash.notice ?? '');
          return;
        }
        if (slash.kind === 'send-prompt') {
          setSlashNotice('');
          void actions.send(delivery, slash.prompt);
          return;
        }
      }
      setSlashNotice('');
      void actions.send(delivery);
    },
    [vm.draft, displayModeController, actions],
  );
  const handleJumpToArtifactMessage = useCallback(
    (item: ConversationArtifactItem) => {
      setArtifactsOpen(false);
      setArtifactPreview(null);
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
  const closeArtifactPreview = useCallback(() => {
    artifactPreviewReqRef.current += 1;
    setArtifactPreview(null);
  }, []);
  const handleSelectArtifact = useCallback(
    (item: ConversationArtifactItem) => {
      setArtifactsOpen(false);
      artifactPreviewReqRef.current += 1;
      if (item.card.kind === 'visual') {
        setArtifactPreview({
          kind: 'visual',
          card: item.card,
          cardKey: item.cardKey,
          sessionItem: item,
        });
        return;
      }
      handleJumpToArtifactMessage(item);
    },
    [handleJumpToArtifactMessage],
  );
  const handleSelectRecentArtifact = useCallback(
    async (item: PersistedChatArtifactSummary) => {
      setArtifactsOpen(false);
      if (!onLoadPersistedArtifact) return;
      const reqId = (artifactPreviewReqRef.current += 1);
      setArtifactPreview({
        kind: 'html',
        id: item.id,
        title: item.title,
        summary: item.summary,
        html: '',
        loading: true,
      });
      try {
        const result = await onLoadPersistedArtifact(item.id);
        if (reqId !== artifactPreviewReqRef.current) return;
        const record = result.artifact;
        if (record.kind === 'visual') {
          const visualCard: InteractiveVisualCard = record.card ?? {
            version: 1,
            kind: 'visual',
            ...(record.cardId ? { id: record.cardId } : {}),
            title: record.title,
            ...(record.summary ? { summary: record.summary } : {}),
            html: record.html,
            ...(record.height !== undefined ? { height: record.height } : {}),
            annotatable: record.annotatable !== false,
          };
          setArtifactPreview({
            kind: 'visual',
            card: visualCard,
            cardKey: `persisted:${record.id}`,
          });
          return;
        }
        setArtifactPreview({
          kind: 'html',
          id: record.id,
          title: record.title,
          summary: record.summary,
          html: record.html,
          loading: false,
        });
      } catch (error) {
        if (reqId !== artifactPreviewReqRef.current) return;
        setArtifactPreview({
          kind: 'html',
          id: item.id,
          title: item.title,
          summary: item.summary,
          html: '',
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [onLoadPersistedArtifact],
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
    attachModalOpen: attachOpen || Boolean(effectiveAnnotatorTarget),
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
  const liveCaptureDisabled = Boolean(
    !liveSlotCapture ||
    liveSlotCapture.capturing ||
    attachOpen ||
    !vm.connected ||
    voiceDictation.active,
  );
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
      style={[styles.container, { paddingBottom: applyBottomSafeArea ? insets.bottom : 0 }]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      keyboardVerticalOffset={embedded ? 90 : 100}
    >
      <Modal
        transparent
        visible={Boolean(vm.history)}
        animationType="none"
        onRequestClose={actions.dismissSaved}
      >
        <View style={styles.historyShade}>
          <View style={styles.historyDialog}>
            <Pressable
              testID="companion-native-history-close"
              accessibilityRole="button"
              style={styles.button}
              onPress={actions.dismissSaved}
            >
              <Text style={styles.buttonText}>Close saved output</Text>
            </Pressable>
            <Text style={styles.muted}>
              {vm.history?.loading
                ? 'Reading saved page…'
                : vm.history?.error || 'Saved output, read-only'}
            </Text>
            <ScrollView>
              {vm.history?.page
                ? nativeTimeline(vm.history.page.events).map((entry) => (
                    <View key={entry.key} style={styles.card}>
                      <Text style={styles.muted}>{entry.kind}</Text>
                      <Text style={styles.text}>{entry.text}</Text>
                    </View>
                  ))
                : null}
            </ScrollView>
            {vm.history?.page?.hasMore ? (
              <Pressable
                accessibilityRole="button"
                style={styles.button}
                onPress={() => void actions.readSaved(vm.history?.page?.cursor)}
              >
                <Text style={styles.buttonText}>Next saved page</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal>
      <NativeArtifactsSheet
        visible={artifactsOpen}
        items={mergedArtifacts.sessionItems}
        recentItems={mergedArtifacts.recentItems}
        loadingRecent={loadingPersistedArtifacts && mergedArtifacts.recentItems.length === 0}
        onClose={() => setArtifactsOpen(false)}
        onSelect={handleSelectArtifact}
        onJumpToMessage={handleJumpToArtifactMessage}
        onSelectRecent={(item) => void handleSelectRecentArtifact(item)}
      />
      {artifactPreview?.kind === 'visual' ? (
        <NativeVisualCard
          modalOnly
          card={artifactPreview.card}
          cardKey={artifactPreview.cardKey}
          disabled={!vm.canSendInput}
          receipt={vm.cardReceipts?.[artifactPreview.cardKey]}
          onSendAnnotations={async (replyText, summary) => {
            const outcome = await submitCard(artifactPreview.cardKey, replyText, summary);
            return outcome.status !== 'failed';
          }}
          onNavigate={onNavigateCard}
          onJumpToMessage={
            artifactPreview.sessionItem
              ? () => {
                  const target = artifactPreview.sessionItem!;
                  closeArtifactPreview();
                  handleJumpToArtifactMessage(target);
                }
              : undefined
          }
          onCloseModal={closeArtifactPreview}
        />
      ) : null}
      {artifactPreview?.kind === 'html' ? (
        <StandaloneHtmlArtifactModal
          visible
          artifactId={artifactPreview.id}
          title={artifactPreview.title}
          summary={artifactPreview.summary}
          html={artifactPreview.html}
          loading={artifactPreview.loading}
          error={artifactPreview.error}
          onClose={closeArtifactPreview}
        />
      ) : null}
      <NativeContextMeterSheet
        visible={contextMeterOpen}
        metrics={contextFill}
        canCompact={vm.canSendInput}
        compactPending={vm.busy}
        onClose={() => setContextMeterOpen(false)}
        onCompact={handleCompactContext}
        onNewSessionHere={handleNewSessionFromContext}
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
        <View testID="companion-native-header" style={styles.compactHeader}>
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
          {vm.session || mergedArtifacts.totalCount > 0 ? (
            <View style={styles.headerControlsRow}>
              {vm.session ? (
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
              ) : null}
              {mergedArtifacts.totalCount > 0 ? (
                <Pressable
                  testID="companion-native-artifacts-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={`Artifacts (${mergedArtifacts.totalCount})`}
                  style={styles.artifactsBadge}
                  onPress={() => {
                    setArtifactsOpen(true);
                    onRefreshPersistedArtifacts?.();
                  }}
                >
                  <Text style={styles.artifactsBadgeText}>
                    Artifacts ({mergedArtifacts.totalCount})
                  </Text>
                </Pressable>
              ) : null}
              {vm.session && contextFill ? (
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
            <View style={styles.compactHeaderMeta}>
              {mergedArtifacts.totalCount > 0 ? (
                <Pressable
                  testID="companion-native-artifacts-toggle"
                  accessibilityRole="button"
                  accessibilityLabel={`Artifacts (${mergedArtifacts.totalCount})`}
                  style={styles.artifactsBadge}
                  onPress={() => {
                    setArtifactsOpen(true);
                    onRefreshPersistedArtifacts?.();
                  }}
                >
                  <Text style={styles.artifactsBadgeText}>
                    Artifacts ({mergedArtifacts.totalCount})
                  </Text>
                </Pressable>
              ) : null}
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
        {jumpLabel ? (
          <Pressable
            testID="companion-native-jump-latest"
            accessibilityRole="button"
            style={styles.jumpLatest}
            onPress={() => {
              setFollow(NATIVE_FOLLOW_LATEST);
              // Instant, like Command Center: an animated scroll reports positions short of the end.
              scrollToLatest(viewport.current.content);
            }}
          >
            <Text style={styles.buttonText}>{jumpLabel}</Text>
          </Pressable>
        ) : null}
      </View>
      {selected && vm.resume.available ? (
        <View testID="companion-native-resume-footer" style={styles.composer}>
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
        <View style={styles.composer}>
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
          <NativeAttachmentPickerModal
            visible={attachOpen}
            capabilities={vm.multimodal}
            existingCount={vm.attachments?.length ?? 0}
            onClose={() => setAttachOpen(false)}
            onAttach={actions.addAttachment}
          />
          <ImageAnnotatorModal
            visible={Boolean(effectiveAnnotatorTarget) && !attachOpen}
            target={effectiveAnnotatorTarget}
            primaryActionLabel={
              activeLiveCapture
                ? supportsImageAttachments
                  ? 'Send'
                  : 'Send notes only'
                : 'Add to draft'
            }
            primaryActionDisabledReason={
              activeLiveCapture ? liveCaptureSendDisabledReason : undefined
            }
            onSubmit={activeLiveCapture ? handleSendLiveCapture : handleApplyVisualFeedback}
            secondaryActionLabel={
              activeLiveCapture && composerEditable && !attachmentSlotsFull
                ? supportsImageAttachments
                  ? 'Add to draft'
                  : 'Add notes to draft'
                : undefined
            }
            onSecondaryAction={
              activeLiveCapture && composerEditable && !attachmentSlotsFull
                ? handleAddLiveCaptureToDraft
                : undefined
            }
            showCopyAction={Boolean(activeLiveCapture)}
            onClose={() => {
              if (annotatingAttachmentId) {
                setAnnotatingAttachmentId(null);
              } else {
                liveSlotCapture?.cancelCapture();
              }
            }}
          />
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
            {liveSlotCapture ? (
              <Pressable
                testID="companion-native-capture-screen-button"
                accessibilityRole="button"
                accessibilityLabel={
                  liveSlotCapture.capturing
                    ? 'Capturing live slot screen'
                    : 'Capture live slot screen'
                }
                accessibilityState={{
                  disabled: liveCaptureDisabled,
                  busy: liveSlotCapture.capturing,
                }}
                disabled={liveCaptureDisabled}
                style={[styles.composerAttachButton, liveCaptureDisabled && styles.disabled]}
                onPress={() => void liveSlotCapture.captureNow()}
              >
                {liveSlotCapture.capturing ? (
                  <ActivityIndicator size="small" color={colors.accent} />
                ) : (
                  <Ionicons name="camera-outline" size={18} color={colors.accent} />
                )}
              </Pressable>
            ) : null}
            <TextInput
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
            <Pressable
              testID="companion-native-voice-dictate"
              accessibilityRole="button"
              accessibilityLabel={voiceDictation.micButton.accessibilityLabel}
              accessibilityHint={voiceDictation.micButton.accessibilityHint}
              accessibilityState={{
                disabled: voiceDictation.micButton.disabled,
                selected: voiceDictation.micButton.active,
              }}
              disabled={voiceDictation.micButton.disabled}
              style={[
                styles.composerMicButton,
                voiceDictation.micButton.active && styles.composerMicButtonActive,
                voiceDictation.micButton.needsSetup && styles.composerMicButtonSetup,
                voiceDictation.micButton.disabled && styles.disabled,
              ]}
              onPress={voiceDictation.toggleDictation}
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
            </Pressable>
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
