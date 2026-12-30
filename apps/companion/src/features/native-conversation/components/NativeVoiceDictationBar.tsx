import { Ionicons } from '@expo/vector-icons';
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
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
  downloadProgress: number | null;
  canDownloadInline: boolean;
  elapsedMs: number;
  waveformBars: readonly number[];
  canStopAndSend: boolean;
  onStopToDraft: () => void;
  onStopAndSend: () => void;
  onCancel: () => void;
  onDownloadModel: () => void;
  onDismiss: () => void;
  onOpenVoiceSettings?: () => void;
}

function CancelDictationButton({ onCancel }: { onCancel: () => void }) {
  return (
    <ScalePressable
      testID="companion-native-voice-cancel"
      accessibilityRole="button"
      accessibilityLabel="Cancel voice dictation"
      haptic="selection"
      scaleTo={0.96}
      style={styles.secondaryAction}
      onPress={onCancel}
    >
      <Text style={styles.secondaryActionText}>Cancel</Text>
    </ScalePressable>
  );
}

export function NativeVoiceDictationBar({
  phase,
  statusMessage,
  permissionBlocked,
  downloadProgress,
  canDownloadInline,
  elapsedMs,
  waveformBars,
  canStopAndSend,
  onStopToDraft,
  onStopAndSend,
  onCancel,
  onDownloadModel,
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
          <CancelDictationButton onCancel={onCancel} />
          <View style={styles.recordingRightActions}>
            <ScalePressable
              testID="companion-native-voice-stop"
              accessibilityRole="button"
              accessibilityLabel="Stop and transcribe into draft"
              haptic="selection"
              scaleTo={0.96}
              style={styles.secondaryAction}
              onPress={onStopToDraft}
            >
              <Text style={styles.transcribeActionText}>Transcribe</Text>
            </ScalePressable>
            {canStopAndSend ? (
              <ScalePressable
                testID="companion-native-voice-stop-send"
                accessibilityRole="button"
                accessibilityLabel="Stop dictation and send message"
                haptic="light"
                scaleTo={0.96}
                style={styles.primaryAction}
                onPress={onStopAndSend}
              >
                <Text style={styles.primaryActionText}>Stop & Send</Text>
              </ScalePressable>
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
          <CancelDictationButton onCancel={onCancel} />
        </View>
      </View>
    );
  }

  if (phase === 'downloading') {
    const pct =
      downloadProgress != null && Number.isFinite(downloadProgress)
        ? Math.round(Math.min(1, Math.max(0, downloadProgress)) * 100)
        : null;
    return (
      <View testID="companion-native-voice-bar" style={[styles.bar, styles.setupBar]}>
        <View style={styles.statusRow}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Text testID="companion-native-voice-status" style={styles.statusText}>
            {statusMessage ||
              (pct !== null ? `Downloading voice model: ${pct}%` : 'Preparing voice model…')}
          </Text>
        </View>
        {pct !== null ? (
          <View testID="companion-native-voice-download-progress" style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${pct}%` }]} />
          </View>
        ) : null}
      </View>
    );
  }

  if (phase === 'model_unavailable') {
    return (
      <View testID="companion-native-voice-bar" style={[styles.bar, styles.setupBar]}>
        <View style={styles.statusRow}>
          <Ionicons name="mic-off-outline" size={16} color={colors.statusWarn} />
          <Text testID="companion-native-voice-status" style={styles.statusText}>
            {statusMessage || 'Download an on-device voice model to dictate.'}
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
          {canDownloadInline ? (
            <Pressable
              testID="companion-native-voice-download"
              accessibilityRole="button"
              accessibilityLabel="Download on-device voice model"
              style={styles.primaryAction}
              onPress={onDownloadModel}
            >
              <Text style={styles.primaryActionText}>Download voice model</Text>
            </Pressable>
          ) : null}
          {onOpenVoiceSettings ? (
            <Pressable
              testID="companion-native-voice-setup"
              accessibilityRole="button"
              accessibilityLabel="Open voice model settings"
              style={styles.setupButton}
              onPress={onOpenVoiceSettings}
            >
              <Text style={styles.setupButtonText}>Settings</Text>
            </Pressable>
          ) : null}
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
    ...tabularNums,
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
    gap: spacing.xs + 2,
  },
  setupButton: {
    backgroundColor: colors.bgCardHover,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
    minHeight: 30,
    justifyContent: 'center',
  },
  setupButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.bgCardHover,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: colors.accent,
  },
});
