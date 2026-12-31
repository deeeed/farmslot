import { Ionicons } from '@expo/vector-icons';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { StyleSheet, View } from 'react-native';

import { ScalePressable } from '../../components/ui/ScalePressable';
import type { VoiceFieldProps } from '../../components/VoiceTextInput';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { colors, radii, spacing } from '../../lib/theme';
import { NativeVoiceDictationBar } from '../native-conversation/components/NativeVoiceDictationBar';
import type { LocalVoiceMicButtonState } from '../native-conversation/local-voice-dictation';
import { useLocalVoiceDictation } from '../native-conversation/use-local-voice-dictation';
import { VoiceClipList } from '../voice-clips/components/VoiceClipList';
import {
  useGatewayTranscriptionAllowed,
  useVoiceClipOwner,
  useVoiceClips,
} from '../voice-clips/use-voice-clips';
import { nextVoiceClipToDeliver, type VoiceClip } from '../voice-clips/voice-clip';
import { voiceClips } from '../voice-clips/voice-clips';

import { deliverFieldClip, unnamedField, VOICE_FIELD_CLIP_SCOPE } from './voice-field-clips';
import { FieldText } from './voice-field-text';
import { fieldViews } from './voice-field-views';

const NOOP = () => undefined;

const IDLE_MIC: Pick<LocalVoiceMicButtonState, 'active' | 'busy' | 'disabled' | 'needsSetup'> = {
  active: false,
  busy: false,
  disabled: false,
  needsSetup: false,
};

function FieldMicButton({
  mic,
  label,
  testID,
  onPress,
}: {
  mic: typeof IDLE_MIC;
  label: string;
  testID: string;
  onPress: () => void;
}) {
  return (
    <ScalePressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={mic.active ? 'Stop voice dictation' : `Dictate: ${label}`}
      accessibilityState={{ disabled: mic.disabled, selected: mic.active, busy: mic.busy }}
      disabled={mic.disabled}
      haptic="light"
      scaleTo={0.94}
      hitSlop={4}
      style={[
        styles.mic,
        mic.active && styles.micActive,
        mic.needsSetup && styles.micSetup,
        mic.disabled && styles.micDisabled,
      ]}
      onPress={onPress}
    >
      <Ionicons
        name={mic.active ? 'stop' : mic.busy ? 'ellipsis-horizontal' : 'mic-outline'}
        size={18}
        color={mic.active ? '#fff' : mic.needsSetup ? colors.statusWarn : colors.accent}
      />
    </ScalePressable>
  );
}

/** The recorder of one field. Mounted by its first press, which also starts the recording. */
function FieldRecorder({
  field,
  label,
  testID,
  editable,
  onPress,
}: Pick<VoiceFieldProps, 'label' | 'testID' | 'editable'> & {
  field: string;
  onPress: () => void;
}) {
  const voice = useLocalVoiceDictation({
    sessionScope: `${VOICE_FIELD_CLIP_SCOPE}:${field}`,
    clipScope: VOICE_FIELD_CLIP_SCOPE,
    clipField: field,
    editable,
    composerVisible: editable,
    canSendInput: false,
    hasUploadingAttachments: false,
    attachModalOpen: false,
    focused: useSafeIsFocused(),
  });
  const started = useRef(false);
  const { engineKnown, toggleDictation } = voice;
  useEffect(() => {
    if (!engineKnown || started.current) return;
    started.current = true;
    toggleDictation();
  }, [engineKnown, toggleDictation]);
  return (
    <>
      <FieldMicButton
        mic={voice.micButton}
        label={label}
        testID={testID}
        onPress={() => {
          onPress();
          voice.toggleDictation();
        }}
      />
      {voice.showBar ? (
        <View style={styles.below}>
          <NativeVoiceDictationBar
            phase={voice.phase}
            statusMessage={voice.statusMessage}
            permissionBlocked={voice.permissionBlocked}
            downloadProgress={voice.downloadProgress}
            canDownloadInline={voice.canDownloadInline}
            elapsedMs={voice.elapsedMs}
            waveformBars={voice.waveformBars}
            canStopAndSend={false}
            onStopToDraft={voice.stopToDraft}
            onStopAndSend={NOOP}
            onCancel={voice.cancelDictation}
            onDownloadModel={voice.downloadVoiceModel}
            onDismiss={voice.dismissStatus}
          />
        </View>
      ) : null}
    </>
  );
}

/** Whether this input takes the field's recordings. One that is locked or covered does not. */
function useTakesClips(field: string, view: object, shown: boolean): boolean {
  useEffect(() => {
    if (!shown) return;
    fieldViews.show(field, view);
    return () => fieldViews.hide(field, view);
  }, [field, view, shown]);
  const current = () => fieldViews.current(field) === view;
  return useSyncExternalStore(fieldViews.subscribe, current, current);
}

function FieldClips({ clips }: { clips: readonly VoiceClip[] }) {
  const gatewayAllowed = useGatewayTranscriptionAllowed();
  return (
    <View style={styles.below}>
      <VoiceClipList
        clips={clips}
        gatewayAllowed={gatewayAllowed}
        onDiscard={(clipId) => void voiceClips.discard(clipId)}
      />
    </View>
  );
}

/** A text input with its microphone, and below them the recording bar and unfinished clips. */
export function VoiceFieldDictation({
  field: named,
  value,
  onChangeText,
  editable,
  maxLength,
  label,
  testID,
  style,
  children,
}: VoiceFieldProps) {
  const [own] = useState(unnamedField);
  const field = named ?? own;
  const [opened, setOpened] = useState(false);
  const owned = useVoiceClips(useVoiceClipOwner(VOICE_FIELD_CLIP_SCOPE));
  const [view] = useState(() => ({}));
  const focused = useSafeIsFocused();
  const takesClips = useTakesClips(field, view, editable && focused);
  const clips = takesClips ? owned.filter((clip) => clip.field === field) : [];

  const text = useRef<FieldText>(undefined);
  text.current ??= new FieldText(value);
  text.current.render(value);
  const next = nextVoiceClipToDeliver(clips);
  useEffect(() => {
    if (!next) return;
    deliverFieldClip(voiceClips, next, (transcript) =>
      onChangeText(text.current?.add(transcript, maxLength) ?? transcript),
    );
  }, [next, onChangeText, maxLength]);

  const micTestID = `${testID}-mic`;
  return (
    <View style={[styles.field, style]}>
      {children}
      {opened ? (
        <FieldRecorder
          field={field}
          label={label}
          testID={micTestID}
          editable={editable}
          onPress={() => fieldViews.show(field, view)}
        />
      ) : (
        <FieldMicButton
          mic={editable ? IDLE_MIC : { ...IDLE_MIC, disabled: true }}
          label={label}
          testID={micTestID}
          onPress={() => {
            fieldViews.show(field, view);
            setOpened(true);
          }}
        />
      )}
      {clips.length ? <FieldClips clips={clips} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // Wraps: the input and the microphone share a line, everything else goes below at full width.
  field: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', gap: spacing.sm },
  below: { width: '100%', gap: spacing.xs },
  mic: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micActive: { backgroundColor: colors.statusFail, borderColor: colors.statusFail },
  micSetup: { borderColor: colors.statusWarn + '88' },
  micDisabled: { opacity: 0.4 },
});
