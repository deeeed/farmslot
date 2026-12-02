import { Ionicons } from '@expo/vector-icons';
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import {
  formatDictationElapsed,
  LOCAL_VOICE_DICTATION_BAR_COUNT,
  LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL,
  type LocalVoiceDictationPhase,
} from '../local-voice-dictation';

const WAVEFORM_MAX_BAR_HEIGHT = 20;

export interface NativeVoiceDictationBarProps {
  phase: LocalVoiceDictationPhase;
  statusMessage: string | null;
  permissionBlocked: boolean;
  elapsedMs: number;
  waveformBars: readonly number[];
  canStopAndSend: boolean;
  onStopToDraft: () => void;
  onStopAndSend: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  onOpenVoiceSettings: () => void;
}

export function NativeVoiceDictationBar({
  phase,
  statusMessage,
  permissionBlocked,
  elapsedMs,
  waveformBars,
  canStopAndSend,
  onStopToDraft,
  onStopAndSend,
  onCancel,
  onDismiss,
  onOpenVoiceSettings,
}: NativeVoiceDictationBarProps) {
  if (phase === 'idle' && !statusMessage?.trim()) return null;

  if (phase === 'recording') {
    const paddedBars =
      waveformBars.length >= LOCAL_VOICE_DICTATION_BAR_COUNT
        ? waveformBars
        : [
            ...Array.from(
              { length: LOCAL_VOICE_DICTATION_BAR_COUNT - waveformBars.length },
              () => LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL,
            ),
            ...waveformBars,
          ];

    return (
      <View testID="companion-native-voice-bar" style={[styles.bar, styles.recordingBar]}>
        <View style={styles.recordingTopRow}>
          <View style={styles.recordingMeta}>
            <View style={styles.recordingDot} />
            <Text testID="companion-native-voice-timer" style={styles.timerText}>
              {formatDictationElapsed(elapsedMs)}
            </Text>
          </View>
          <View
            testID="companion-native-voice-waveform"
            style={styles.waveformTrack}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            {paddedBars.map((level, index) => (
              <View
                key={index}
                style={[
                  styles.waveformBar,
                  {
                    height: Math.max(3, Math.round(level * WAVEFORM_MAX_BAR_HEIGHT)),
                    opacity: level <= LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL + 0.02 ? 0.35 : 0.95,
                  },
                ]}
              />
            ))}
          </View>
        </View>
        <View style={styles.recordingActions}>
          <Pressable
            testID="companion-native-voice-cancel"
            accessibilityRole="button"
            accessibilityLabel="Cancel voice dictation"
            style={styles.secondaryAction}
            onPress={onCancel}
          >
            <Text style={styles.secondaryActionText}>Cancel</Text>
          </Pressable>
          <View style={styles.recordingRightActions}>
            <Pressable
              testID="companion-native-voice-stop"
              accessibilityRole="button"
              accessibilityLabel="Stop and transcribe into draft"
              style={styles.secondaryAction}
              onPress={onStopToDraft}
            >
              <Text style={styles.transcribeActionText}>Transcribe</Text>
            </Pressable>
            {canStopAndSend ? (
              <Pressable
                testID="companion-native-voice-stop-send"
                accessibilityRole="button"
                accessibilityLabel="Stop dictation and send message"
                style={styles.primaryAction}
                onPress={onStopAndSend}
              >
                <Text style={styles.primaryActionText}>Stop & Send</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
    );
  }

  if (phase === 'preparing' || phase === 'transcribing') {
    return (
      <View testID="companion-native-voice-bar" style={styles.bar}>
        <View style={styles.statusRow}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text testID="companion-native-voice-status" style={styles.statusText}>
            {statusMessage ||
              (phase === 'preparing' ? 'Preparing microphone…' : 'Transcribing locally…')}
          </Text>
        </View>
      </View>
    );
  }

  if (phase === 'model_unavailable') {
    return (
      <View testID="companion-native-voice-bar" style={[styles.bar, styles.setupBar]}>
        <View style={styles.statusRow}>
          <Ionicons name="mic-off-outline" size={16} color={colors.statusWarn} />
          <Text testID="companion-native-voice-status" style={styles.statusText}>
            {statusMessage || 'Download an on-device voice model in Settings to dictate.'}
          </Text>
          <Pressable
            testID="companion-native-voice-dismiss"
            accessibilityRole="button"
            accessibilityLabel="Dismiss voice setup notice"
            style={styles.dismissButton}
            onPress={onDismiss}
          >
            <Ionicons name="close" size={16} color={colors.textMuted} />
          </Pressable>
        </View>
        <View style={styles.noticeActions}>
          <Pressable
            testID="companion-native-voice-setup"
            accessibilityRole="button"
            accessibilityLabel="Set up voice model in Settings"
            style={styles.setupButton}
            onPress={onOpenVoiceSettings}
          >
            <Text style={styles.setupButtonText}>Set up voice model</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View testID="companion-native-voice-bar" style={[styles.bar, styles.errorBar]}>
      <View style={styles.statusRow}>
        <Ionicons
          name={phase === 'permission_denied' ? 'mic-off-outline' : 'alert-circle-outline'}
          size={16}
          color={colors.statusFail}
        />
        <Text testID="companion-native-voice-status" style={styles.errorText}>
          {statusMessage || 'Voice dictation failed.'}
        </Text>
        <Pressable
          testID="companion-native-voice-dismiss"
          accessibilityRole="button"
          accessibilityLabel="Dismiss voice dictation error"
          style={styles.dismissButton}
          onPress={onDismiss}
        >
          <Ionicons name="close" size={16} color={colors.textMuted} />
        </Pressable>
      </View>
      {phase === 'permission_denied' && permissionBlocked ? (
        <View style={styles.noticeActions}>
          <Pressable
            testID="companion-native-voice-open-os-settings"
            accessibilityRole="button"
            accessibilityLabel="Open device Settings to enable Microphone"
            style={styles.setupButton}
            onPress={() => {
              void Linking.openSettings();
            }}
          >
            <Text style={styles.setupButtonText}>Open Settings</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.sm,
    gap: spacing.xs + 2,
  },
  recordingBar: {
    borderColor: colors.statusFail + '88',
  },
  setupBar: {
    borderColor: colors.statusWarn + '66',
  },
  errorBar: {
    borderColor: colors.statusFail + '66',
  },
  recordingTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  recordingMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    minWidth: 52,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.statusFail,
  },
  timerText: {
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  waveformTrack: {
    flex: 1,
    height: WAVEFORM_MAX_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
  },
  waveformBar: {
    flex: 1,
    maxWidth: 4,
    borderRadius: 2,
    backgroundColor: colors.accent,
  },
  recordingActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  recordingRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  secondaryAction: {
    backgroundColor: colors.bgCardHover,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
    minHeight: 30,
    justifyContent: 'center',
  },
  secondaryActionText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  transcribeActionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  primaryAction: {
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
    minHeight: 30,
    justifyContent: 'center',
  },
  primaryActionText: {
    color: colors.bgBase,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  statusText: {
    flex: 1,
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  errorText: {
    flex: 1,
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  dismissButton: {
    padding: 4,
  },
  noticeActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
  },
  setupButton: {
    backgroundColor: colors.bgCardHover,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
    minHeight: 28,
    justifyContent: 'center',
  },
  setupButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
});
