import { Ionicons } from '@expo/vector-icons';
import { useEffect, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { formatDictationElapsed } from '../../native-conversation/local-voice-dictation';
import {
  type VoiceClip,
  voiceClipHasRecording,
  voiceClipInProgress,
  voiceClipStageLabel,
} from '../voice-clip';
import { voiceClipPlayer } from '../voice-clip-player';
import { voiceClips } from '../voice-clips';

export interface VoiceClipBubbleProps {
  clip: VoiceClip;
  /** Offers the gateway: false where the user chose on-device transcription only. */
  gatewayAllowed: boolean;
  onDiscard: (clipId: string) => void;
  /** Puts a transcribed clip into the open text field, where that takes the user's word. */
  onUse?: (clipId: string) => void;
}

function ClipAction({
  testID,
  label,
  accessibilityLabel,
  primary = false,
  onPress,
}: {
  testID: string;
  label: string;
  accessibilityLabel: string;
  primary?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={6}
      style={[styles.action, primary && styles.primaryAction]}
      onPress={onPress}
    >
      <Text style={[styles.actionText, primary && styles.primaryActionText]}>{label}</Text>
    </Pressable>
  );
}

function ClipReplay({ clip }: { clip: VoiceClip }) {
  const playback = useSyncExternalStore(
    voiceClipPlayer.subscribe,
    voiceClipPlayer.getSnapshot,
    voiceClipPlayer.getSnapshot,
  );
  // The clip leaves the screen or is deleted: its sound goes with it.
  useEffect(() => () => voiceClipPlayer.stop(clip.id), [clip.id]);
  const loaded = playback.clipId === clip.id;
  const playing = loaded && playback.playing;
  // Unknown for a recording found after the app closed.
  const duration = clip.durationMs > 0 ? formatDictationElapsed(clip.durationMs) : '–:––';
  return (
    <View style={styles.row}>
      <Pressable
        testID="companion-voice-clip-play"
        accessibilityRole="button"
        accessibilityLabel={playing ? 'Pause recording' : `Play recording, ${duration}`}
        hitSlop={6}
        style={styles.playButton}
        onPress={() => voiceClipPlayer.toggle(clip)}
      >
        <Ionicons name={playing ? 'pause' : 'play'} size={16} color={colors.bgBase} />
      </Pressable>
      <Text testID="companion-voice-clip-duration" style={styles.duration}>
        {loaded && playback.positionMs > 0
          ? `${formatDictationElapsed(playback.positionMs)} / ${duration}`
          : duration}
      </Text>
      {loaded && playback.error ? <Text style={styles.error}>{playback.error}</Text> : null}
    </View>
  );
}

function FailedClipActions({
  clip,
  gatewayAllowed,
}: Pick<VoiceClipBubbleProps, 'clip' | 'gatewayAllowed'>) {
  if (clip.transcript === null && !voiceClipHasRecording(clip)) return null;
  if (clip.transcript !== null) {
    return (
      <ClipAction
        testID="companion-voice-clip-retry"
        label="Retry send"
        accessibilityLabel="Send this message again"
        primary
        onPress={() => voiceClips.retry(clip.id)}
      />
    );
  }
  return (
    <>
      {gatewayAllowed ? (
        <ClipAction
          testID="companion-voice-clip-retry"
          label="Retry Gateway"
          accessibilityLabel="Transcribe this recording on the gateway"
          primary
          onPress={() => voiceClips.retry(clip.id)}
        />
      ) : null}
      <ClipAction
        testID="companion-voice-clip-local"
        label={clip.modelMissing ? 'Download model & transcribe' : 'Transcribe Locally'}
        accessibilityLabel={
          clip.modelMissing
            ? 'Download the voice model, then transcribe this recording on this device'
            : 'Transcribe this recording on this device'
        }
        onPress={() => voiceClips.transcribeLocally(clip.id, { download: clip.modelMissing })}
      />
    </>
  );
}

/** A recording that is not delivered yet: its stage, its sound, and what to do when it failed. */
export function VoiceClipBubble({ clip, gatewayAllowed, onDiscard, onUse }: VoiceClipBubbleProps) {
  const failed = clip.stage === 'failed';
  const usable = onUse && clip.stage === 'ready';
  const text = [clip.held?.draft.trim(), clip.transcript].filter(Boolean).join(' ');
  const fileCount = clip.held?.files.length ?? 0;
  return (
    <View testID="companion-voice-clip" style={[styles.bubble, failed && styles.failedBubble]}>
      {voiceClipHasRecording(clip) ? <ClipReplay clip={clip} /> : null}
      {text ? <Text style={styles.text}>{text}</Text> : null}
      {fileCount ? (
        <Text style={styles.note}>
          {fileCount === 1 ? '1 attachment' : `${fileCount} attachments`}
        </Text>
      ) : null}
      <View style={styles.row} accessibilityLiveRegion="polite">
        {failed ? (
          <Ionicons name="alert-circle-outline" size={14} color={colors.statusFail} />
        ) : usable || !voiceClipInProgress(clip) ? null : (
          <ActivityIndicator size="small" color={colors.accent} />
        )}
        <Text
          testID="companion-voice-clip-stage"
          style={[styles.stage, failed && styles.error]}
          selectable={failed}
        >
          {usable ? 'Spoken for another image.' : voiceClipStageLabel(clip)}
        </Text>
      </View>
      {clip.unsaved ? (
        <Text style={styles.error}>
          This recording could not be saved. Keep the app open until it is sent.
        </Text>
      ) : null}
      {clip.stage === 'sending' ? null : (
        <View style={styles.actions}>
          {failed ? <FailedClipActions clip={clip} gatewayAllowed={gatewayAllowed} /> : null}
          {usable ? (
            <ClipAction
              testID="companion-voice-clip-use"
              label="Add to this note"
              accessibilityLabel="Add this text to the open note"
              primary
              onPress={() => onUse(clip.id)}
            />
          ) : null}
          <ClipAction
            testID="companion-voice-clip-discard"
            label="Discard"
            accessibilityLabel="Discard this recording"
            onPress={() => onDiscard(clip.id)}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    alignSelf: 'flex-end',
    maxWidth: '92%',
    minWidth: 220,
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    padding: spacing.sm + 2,
    gap: spacing.xs + 2,
  },
  failedBubble: { borderColor: colors.statusFail + '88' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  playButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  duration: {
    ...tabularNums,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  text: { color: colors.textPrimary, fontSize: fonts.sizeSm },
  note: { color: colors.textMuted, fontSize: fonts.sizeXs },
  stage: { flexShrink: 1, color: colors.textSecondary, fontSize: fonts.sizeXs, lineHeight: 16 },
  error: { flexShrink: 1, color: colors.statusFail, fontSize: fonts.sizeXs, lineHeight: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs + 2 },
  action: {
    minHeight: 32,
    justifyContent: 'center',
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.bgCardHover,
  },
  primaryAction: { backgroundColor: colors.accent },
  actionText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  primaryActionText: { color: colors.bgBase },
});
