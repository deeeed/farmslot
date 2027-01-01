import { useCallback } from 'react';
import { KeyboardAvoidingView, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ConversationArtifactItem } from '../../lib/native-artifacts';
import { VoiceClipCellsProvider } from '../voice-clips/components/VoiceClipCell';

import { LivePlanCardsProvider } from './components/live-plan-cards-context';
import { NativeConversationBody } from './components/NativeConversationBody';
import { NativeSessionInfoSheet } from './components/NativeHeaderIdentity';
import { nativeStyles as styles } from './styles/native-conversation.styles';
import type { RecentRecipeFrame } from './live-capture-sources-model';
import { nativeSessionScope } from './native-conversation-controller-helpers';
import type { NativeConversationScreenProps } from './native-conversation-screen.types';
import { useNativeConversationCapture } from './use-native-conversation-capture';
import { useNativeConversationComposer } from './use-native-conversation-composer';
import { useConversationScreenMeta } from './use-native-conversation-screen-meta';
import { useNativeConversationTranscript } from './use-native-conversation-transcript';
import { useNativeDisplayMode } from './use-native-display-mode';
import { useNativeVoiceClips } from './use-native-voice-clips';

export type { NativeConversationScreenProps } from './native-conversation-screen.types';

const EMPTY_RECIPE_FRAMES: readonly RecentRecipeFrame[] = [];

function useSelectArtifact(
  closeArtifacts: () => void,
  scrollToArtifactEntry: (item: ConversationArtifactItem) => boolean,
  onOpenMediaItem: NativeConversationScreenProps['onOpenMediaItem'],
  onNavigateCard: NativeConversationScreenProps['onNavigateCard'],
) {
  return useCallback(
    (item: ConversationArtifactItem) => {
      closeArtifacts();
      if (scrollToArtifactEntry(item)) return;
      if (item.card.kind === 'media' && item.card.items[0] && onOpenMediaItem) {
        onOpenMediaItem(item.card.items[0]);
      } else if (item.card.kind === 'navigate' && item.card.links[0] && onNavigateCard) {
        onNavigateCard(item.card.links[0].target);
      }
    },
    [closeArtifacts, onNavigateCard, onOpenMediaItem, scrollToArtifactEntry],
  );
}

export function NativeConversationScreen(props: NativeConversationScreenProps) {
  const { viewModel: vm, actions, selected, onSelect, onNavigateCard, onOpenMediaItem } = props;
  const embedded = props.embedded ?? false;
  const recentRecipeFrames = props.recentRecipeFrames ?? EMPTY_RECIPE_FRAMES;
  const insets = useSafeAreaInsets();
  const displayModeController = useNativeDisplayMode();
  const cardSessionScope = nativeSessionScope(vm.session);
  const hasUploadingAttachments = Boolean(
    vm.attachments?.some((item) => item.status === 'uploading'),
  );

  const meta = useConversationScreenMeta({
    vm,
    actions,
    selected,
    cardSessionScope,
    onNewSessionHere: props.onNewSessionHere,
  });
  const voice = useNativeVoiceClips({ vm, actions, sessionScope: cardSessionScope, selected });
  const transcript = useNativeConversationTranscript({
    vm,
    actions,
    selected,
    cardSessionScope,
    displayMode: displayModeController.mode,
    voiceClipIds: voice.clipIds,
    onSelect,
    onNavigateCard,
    onOpenMediaItem,
    gatewayUrl: props.gatewayUrl,
    artifactAuthHeaders: props.artifactAuthHeaders,
  });
  const capture = useNativeConversationCapture({
    vm,
    actions,
    cardSessionScope,
    liveSlotCapture: props.liveSlotCapture,
    recentRecipeFrames,
    artifactAuthHeaders: props.artifactAuthHeaders,
    hasUploadingAttachments,
    slashNotice: meta.slashNotice,
    setSlashNotice: meta.setSlashNotice,
  });
  const composerState = useNativeConversationComposer({
    vm,
    actions,
    selected,
    cardSessionScope,
    displayModeController,
    slashNotice: meta.slashNotice,
    setSlashNotice: meta.setSlashNotice,
    attachModalOpen: capture.attachModalOpen,
    hasUploadingAttachments,
    voiceTriggerSeq: props.voiceTriggerSeq,
    contextFillPercent: meta.contextFill?.fillPercent ?? null,
    quickAskContext: props.quickAskContext ?? 'session',
    hideQuickAsks: props.hideQuickAsks ?? false,
  });

  const handleSelectArtifact = useSelectArtifact(
    meta.closeArtifacts,
    transcript.scrollToArtifactEntry,
    onOpenMediaItem,
    onNavigateCard,
  );
  const handleLoadEarlier = useCallback(() => void actions.loadEarlier(), [actions]);
  const handleLoadOmitted = useCallback(() => void actions.loadOmitted(), [actions]);
  const handleRefresh = useCallback(() => void actions.refresh(), [actions]);
  const handleRetryRun = useCallback(() => void actions.retryRun(), [actions]);
  const applyBottomSafeArea = props.bottomSafeArea ?? !embedded;

  return (
    <KeyboardAvoidingView
      testID="companion-screen-native"
      style={[
        styles.container,
        props.transparentBackground && styles.containerTransparent,
        { paddingBottom: applyBottomSafeArea ? insets.bottom : 0 },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      enabled={!(props.disableKeyboardAvoiding ?? false)}
      keyboardVerticalOffset={props.keyboardVerticalOffset ?? (embedded ? 90 : 100)}
    >
      {props.details ? (
        <NativeSessionInfoSheet {...props.details} analytics={meta.sessionAnalytics} />
      ) : null}
      <VoiceClipCellsProvider value={voice.cells}>
        <LivePlanCardsProvider
          cards={meta.artifacts}
          pendingRequests={vm.requests}
          pendingRequestsOmitted={vm.historyObservation.data?.metadataOmitted?.pendingRequests}
          onSelect={handleSelectArtifact}
        >
          <NativeConversationBody
            screenProps={props}
            displayMode={displayModeController.mode}
            onCycleDisplayMode={displayModeController.cycleMode}
            meta={meta}
            transcript={transcript}
            capture={capture}
            composerState={composerState}
            recentRecipeFrames={recentRecipeFrames}
            onSelectArtifact={handleSelectArtifact}
            onLoadEarlier={handleLoadEarlier}
            onLoadOmitted={handleLoadOmitted}
            onRefresh={handleRefresh}
            onRetryRun={handleRetryRun}
          />
        </LivePlanCardsProvider>
      </VoiceClipCellsProvider>
    </KeyboardAvoidingView>
  );
}
