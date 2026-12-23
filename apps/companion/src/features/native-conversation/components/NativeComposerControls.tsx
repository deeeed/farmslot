import { Ionicons } from '@expo/vector-icons';
import { type ComponentRef, type RefObject } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';

import { nativeMultimodalSummary } from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import type { NativeComposerState } from '../../../lib/native-composer';
import { colors } from '../../../lib/theme';
import type { SlotLiveScreenshotBridge } from '../../slot-workspace/use-slot-live-screenshot';
import type { CaptureTriggerAction, RecentRecipeFrame } from '../live-capture-sources-model';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { LocalVoiceDictationController } from '../use-local-voice-dictation';
import type { useNativeConversationController } from '../use-native-conversation-controller';

type Controller = ReturnType<typeof useNativeConversationController>;

export interface CaptureErrorBannerProps {
  reason: string;
  attachDisabled: boolean;
  onPickPhoto: () => void;
  onOpenEvidence?: () => void;
  onDismiss: () => void;
}

export function ComposerCaptureErrorBanner({
  reason,
  attachDisabled,
  onPickPhoto,
  onOpenEvidence,
  onDismiss,
}: CaptureErrorBannerProps) {
  return (
    <View testID="companion-native-capture-error" style={styles.composerCaptureErrorBanner}>
      <Text style={styles.composerCaptureErrorText}>{reason}</Text>
      {!attachDisabled ? (
        <Pressable
          testID="companion-native-capture-error-pick-photo"
          accessibilityRole="button"
          accessibilityLabel="Pick photo instead"
          style={styles.composerCaptureErrorAction}
          onPress={onPickPhoto}
        >
          <Text style={styles.composerCaptureErrorActionText}>Pick photo</Text>
        </Pressable>
      ) : null}
      {onOpenEvidence ? (
        <Pressable
          testID="companion-native-capture-error-evidence"
          accessibilityRole="button"
          accessibilityLabel="Open slot evidence"
          style={styles.composerCaptureErrorAction}
          onPress={onOpenEvidence}
        >
          <Text style={styles.composerCaptureErrorActionText}>Evidence</Text>
        </Pressable>
      ) : null}
      <Pressable
        testID="companion-native-capture-error-dismiss"
        accessibilityRole="button"
        accessibilityLabel="Dismiss screenshot error"
        style={styles.composerCaptureErrorDismiss}
        onPress={onDismiss}
      >
        <Text style={styles.composerCaptureErrorDismissText}>×</Text>
      </Pressable>
    </View>
  );
}

interface VoiceMicButtonProps {
  micButton: LocalVoiceDictationController['micButton'];
  onPress: () => void;
  onLongPress: () => void;
}

function ComposerVoiceMicButton({ micButton, onPress, onLongPress }: VoiceMicButtonProps) {
  return (
    <ScalePressable
      testID="companion-native-voice-dictate"
      accessibilityRole="button"
      accessibilityLabel={micButton.accessibilityLabel}
      accessibilityHint={
        micButton.accessibilityHint ?? 'Tap to toggle or press and hold to start dictation'
      }
      accessibilityState={{
        disabled: micButton.disabled,
        selected: micButton.active,
      }}
      disabled={micButton.disabled}
      scaleTo={0.94}
      style={[
        styles.composerMicButton,
        micButton.active && styles.composerMicButtonActive,
        micButton.needsSetup && styles.composerMicButtonSetup,
        micButton.disabled && styles.disabled,
      ]}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={250}
    >
      <Ionicons
        name={micButton.active ? 'stop' : micButton.busy ? 'ellipsis-horizontal' : 'mic-outline'}
        size={18}
        color={micButton.active ? '#fff' : micButton.needsSetup ? colors.statusWarn : colors.accent}
      />
    </ScalePressable>
  );
}

interface ComposerActionButtonsProps {
  composer: NativeComposerState;
  localSlashReady: boolean;
  transcribingDictation: boolean;
  onSend: (delivery?: 'steer') => void;
  onStop: () => void;
}

function ComposerActionButtons({
  composer,
  localSlashReady,
  transcribingDictation,
  onSend,
  onStop,
}: ComposerActionButtonsProps) {
  const primaryDisabled =
    (!localSlashReady && Boolean(composer.primaryAction?.disabled)) || transcribingDictation;
  return (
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
          onPress={() => onSend(composer.secondaryAction?.delivery)}
        >
          <Text style={styles.composerSecondaryButtonText}>{composer.secondaryAction.label}</Text>
        </Pressable>
      ) : null}
      {composer.primaryAction ? (
        <Pressable
          testID={composer.primaryAction.testID}
          accessibilityRole="button"
          accessibilityLabel={composer.primaryAction.accessibilityLabel}
          accessibilityHint={composer.primaryAction.accessibilityHint}
          disabled={primaryDisabled}
          style={[
            styles.composerPrimaryButton,
            composer.primaryAction.kind === 'steer' && styles.composerSteerButton,
            primaryDisabled && styles.disabled,
          ]}
          onPress={() => onSend(composer.primaryAction?.delivery)}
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
          onPress={onStop}
        >
          <View style={styles.stopSquare} />
          {!composer.stopAction.compactIconOnly ? (
            <Text style={styles.composerStopButtonText}>Stop</Text>
          ) : null}
        </Pressable>
      ) : null}
    </View>
  );
}

export interface ComposerInputRowProps {
  vm: Controller['viewModel'];
  composer: NativeComposerState;
  composerEditable: boolean;
  localSlashReady: boolean;
  transcribingDictation: boolean;
  voiceDictation: LocalVoiceDictationController;
  draftInputRef: RefObject<ComponentRef<typeof TextInput> | null>;
  attachDisabled: boolean;
  captureTriggerAction: CaptureTriggerAction;
  liveCaptureDisabled: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames: readonly RecentRecipeFrame[];
  onOpenAttach: () => void;
  onTriggerScreenCapture: () => void;
  onChangeDraft: (value: string) => void;
  onSelectDraft: (selection: { start: number; end: number }) => void;
  onBlurDraft: () => void;
  onSend: (delivery?: 'steer') => void;
  onStop: () => void;
  onVoiceMicPress: () => void;
  onVoiceMicLongPress: () => void;
}

export function ComposerInputRow(props: ComposerInputRowProps) {
  const {
    vm,
    composer,
    composerEditable,
    localSlashReady,
    transcribingDictation,
    voiceDictation,
    draftInputRef,
    attachDisabled,
    captureTriggerAction,
    liveCaptureDisabled,
    liveSlotCapture,
    recentRecipeFrames,
  } = props;
  return (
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
        onPress={props.onOpenAttach}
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
          onPress={props.onTriggerScreenCapture}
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
        editable={composerEditable && !transcribingDictation}
        value={vm.draft}
        onChangeText={props.onChangeDraft}
        onSelectionChange={(event) => props.onSelectDraft(event.nativeEvent.selection)}
        onBlur={props.onBlurDraft}
      />
      <ComposerVoiceMicButton
        micButton={voiceDictation.micButton}
        onPress={props.onVoiceMicPress}
        onLongPress={props.onVoiceMicLongPress}
      />
      <ComposerActionButtons
        composer={composer}
        localSlashReady={localSlashReady}
        transcribingDictation={transcribingDictation}
        onSend={props.onSend}
        onStop={props.onStop}
      />
    </View>
  );
}
