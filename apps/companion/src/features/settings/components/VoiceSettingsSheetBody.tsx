import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import {
  getVoiceAsrModelBadge,
  getVoiceAsrModelSourceLabel,
  getVoiceAsrStorageRequirementLabel,
  VOICE_ASR_MODELS,
  type VoiceAsrModel,
  type VoiceAsrModelState,
  type VoiceCopilotRuntimeState,
} from '../../../lib/voice-copilot';

export interface VoiceSettingsSheetBodyProps {
  selectedVoiceModel: VoiceAsrModel;
  selectedVoiceModelId: string;
  voiceModelState: VoiceAsrModelState | null;
  voiceRuntimeState: VoiceCopilotRuntimeState | null;
  voiceModelStatusLabel: string;
  voiceModelStatusColor: string;
  voiceModelSelectionLocked: boolean;
  voiceRuntimePending: boolean;
  voiceModelActionBlocked: boolean;
  isDownloadingVoiceModel: boolean;
  isResettingVoiceModel: boolean;
  isTestingVoiceAsr: boolean;
  showVoiceModelStatusDetail: boolean;
  voiceModelMessage: string | null;
  voiceModelMessageFailed: boolean;
  microphoneTitle: string;
  microphoneBody: string;
  microphoneStatusLabel: string;
  microphoneStatusColor: string;
  microphonePermissionMissing: boolean;
  microphoneAttentionColor: string;
  microphonePermissionMessage: string | null;
  microphonePermissionFailed: boolean;
  microphonePermissionActionLabel: string | null;
  isRequestingMicrophonePermission: boolean;
  gatewayVoiceSttReady: boolean;
  gatewayVoiceSttLabel: string;
  gatewayVoiceSttDetail: string;
  onRequestMicrophonePermission: () => void;
  onSelectVoiceModel: (modelId: string) => void;
  onDownloadVoiceModel: () => void;
  onTestVoiceModel: () => void;
  onResetVoiceModel: () => void;
}

function VoiceModelChoices({
  selectedModelId,
  selectionLocked,
  disabled,
  onSelect,
}: {
  selectedModelId: string;
  selectionLocked: boolean;
  disabled: boolean;
  onSelect: (modelId: string) => void;
}) {
  return (
    <View style={styles.modelChoices}>
      {VOICE_ASR_MODELS.map((model) => {
        const selected = model.id === selectedModelId;
        return (
          <Pressable
            key={model.id}
            testID={`voice-model-${model.id}`}
            style={[
              styles.modelChoice,
              selected && styles.modelChoiceActive,
              selectionLocked && styles.disabledButton,
            ]}
            onPress={() => onSelect(model.id)}
            disabled={disabled}
          >
            <Text style={[styles.modelName, selected && styles.modelNameActive]} numberOfLines={1}>
              {model.name}
            </Text>
            <Text style={styles.modelMeta} numberOfLines={2}>
              {getVoiceAsrModelBadge(model)} · {getVoiceAsrStorageRequirementLabel(model)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function VoiceModelStatusDetail({
  state,
  message,
  failed,
  runtimeState,
}: {
  state: VoiceAsrModelState;
  message: string | null;
  failed: boolean;
  runtimeState: VoiceCopilotRuntimeState | null;
}) {
  return (
    <View style={styles.statusDetailCard}>
      <Text style={styles.statusDetailTitle}>
        {state.model.name} · {getVoiceAsrModelSourceLabel(state.source)}
      </Text>
      <Text
        testID="voice-model-message"
        style={[styles.statusMessage, failed ? styles.statusError : styles.statusOk]}
      >
        {message ?? state.message}
      </Text>
      {state.progress != null && state.status !== 'ready' ? (
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${Math.round(state.progress * 100)}%` }]} />
        </View>
      ) : null}
      {runtimeState ? <Text style={styles.runtimeText}>{runtimeState.message}</Text> : null}
    </View>
  );
}

export function VoiceSettingsSheetBody({
  selectedVoiceModel,
  selectedVoiceModelId,
  voiceModelState,
  voiceRuntimeState,
  voiceModelStatusLabel,
  voiceModelStatusColor,
  voiceModelSelectionLocked,
  voiceRuntimePending,
  voiceModelActionBlocked,
  isDownloadingVoiceModel,
  isResettingVoiceModel,
  isTestingVoiceAsr,
  showVoiceModelStatusDetail,
  voiceModelMessage,
  voiceModelMessageFailed,
  microphoneTitle,
  microphoneBody,
  microphoneStatusLabel,
  microphoneStatusColor,
  microphonePermissionMissing,
  microphoneAttentionColor,
  microphonePermissionMessage,
  microphonePermissionFailed,
  microphonePermissionActionLabel,
  isRequestingMicrophonePermission,
  gatewayVoiceSttReady,
  gatewayVoiceSttLabel,
  gatewayVoiceSttDetail,
  onRequestMicrophonePermission,
  onSelectVoiceModel,
  onDownloadVoiceModel,
  onTestVoiceModel,
  onResetVoiceModel,
}: VoiceSettingsSheetBodyProps) {
  return (
    <View style={styles.stack}>
      <View
        style={[
          styles.sectionCard,
          microphonePermissionMissing && {
            backgroundColor: microphoneAttentionColor + '14',
            borderColor: microphoneAttentionColor + '88',
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>{microphoneTitle}</Text>
            <Text style={styles.helperText}>{microphoneBody}</Text>
          </View>
          <View style={[styles.statusPill, { borderColor: microphoneStatusColor + '88' }]}>
            <View style={[styles.statusDot, { backgroundColor: microphoneStatusColor }]} />
            <Text style={[styles.statusText, { color: microphoneStatusColor }]}>
              {microphoneStatusLabel}
            </Text>
          </View>
        </View>
        {microphonePermissionMessage ? (
          <Text
            style={[
              styles.statusMessage,
              microphonePermissionFailed ? styles.statusError : styles.statusOk,
            ]}
          >
            {microphonePermissionMessage}
          </Text>
        ) : null}
        {microphonePermissionMissing ? (
          microphonePermissionActionLabel ? (
            <Pressable
              style={[styles.button, isRequestingMicrophonePermission && styles.disabledButton]}
              onPress={onRequestMicrophonePermission}
              disabled={isRequestingMicrophonePermission}
            >
              <Text style={styles.buttonText}>{microphonePermissionActionLabel}</Text>
            </Pressable>
          ) : (
            <ActivityIndicator color={colors.statusWarn} />
          )
        ) : null}
      </View>

      <View style={styles.sectionCard}>
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>Gateway STT Status</Text>
            <Text style={styles.helperText}>{gatewayVoiceSttDetail}</Text>
          </View>
          <View
            style={[
              styles.statusPill,
              {
                borderColor: (gatewayVoiceSttReady ? colors.statusOk : colors.textMuted) + '88',
              },
            ]}
          >
            <View
              style={[
                styles.statusDot,
                {
                  backgroundColor: gatewayVoiceSttReady ? colors.statusOk : colors.textMuted,
                },
              ]}
            />
            <Text
              style={[
                styles.statusText,
                { color: gatewayVoiceSttReady ? colors.statusOk : colors.textSecondary },
              ]}
            >
              {gatewayVoiceSttLabel}
            </Text>
          </View>
        </View>
      </View>

      <View style={styles.sectionCard}>
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>On-Device Transcription</Text>
            <Text style={styles.helperText} numberOfLines={1}>
              {selectedVoiceModel.name} · {getVoiceAsrModelBadge(selectedVoiceModel)}
            </Text>
          </View>
          <View style={[styles.statusPill, { borderColor: voiceModelStatusColor + '88' }]}>
            <View style={[styles.statusDot, { backgroundColor: voiceModelStatusColor }]} />
            <Text style={[styles.statusText, { color: voiceModelStatusColor }]}>
              {voiceModelStatusLabel}
            </Text>
          </View>
        </View>

        <VoiceModelChoices
          selectedModelId={selectedVoiceModelId}
          selectionLocked={voiceModelSelectionLocked}
          disabled={voiceModelSelectionLocked || isDownloadingVoiceModel || isResettingVoiceModel}
          onSelect={onSelectVoiceModel}
        />

        {showVoiceModelStatusDetail && voiceModelState ? (
          <VoiceModelStatusDetail
            state={voiceModelState}
            message={voiceModelMessage}
            failed={voiceModelMessageFailed}
            runtimeState={voiceRuntimeState}
          />
        ) : null}

        <View style={styles.buttonRow}>
          {voiceModelState?.status !== 'ready' && voiceModelState?.source !== 'configured' ? (
            <Pressable
              testID="voice-model-download"
              style={[
                styles.button,
                styles.compactButton,
                voiceModelActionBlocked && styles.disabledButton,
              ]}
              onPress={onDownloadVoiceModel}
              disabled={voiceModelActionBlocked}
            >
              <Text style={styles.buttonText}>
                {voiceRuntimePending
                  ? 'Checking Runtime…'
                  : isDownloadingVoiceModel
                    ? 'Setting Up…'
                    : 'Download Model'}
              </Text>
            </Pressable>
          ) : null}
          {voiceModelState?.status === 'ready' ? (
            <Pressable
              testID="voice-model-test"
              style={[
                styles.button,
                styles.secondaryButton,
                styles.compactButton,
                voiceModelActionBlocked && styles.disabledButton,
              ]}
              onPress={onTestVoiceModel}
              disabled={voiceModelActionBlocked}
            >
              <Text style={styles.buttonText}>
                {voiceRuntimePending ? 'Checking…' : isTestingVoiceAsr ? 'Testing…' : 'Test Model'}
              </Text>
            </Pressable>
          ) : null}
          {voiceModelState?.status !== 'not_downloaded' &&
          voiceModelState?.source !== 'configured' ? (
            <Pressable
              testID="voice-model-reset"
              style={[
                styles.button,
                styles.dangerButton,
                styles.compactButton,
                isResettingVoiceModel && styles.disabledButton,
              ]}
              onPress={onResetVoiceModel}
              disabled={isDownloadingVoiceModel || isResettingVoiceModel}
            >
              <Text style={styles.buttonText}>
                {isResettingVoiceModel ? 'Resetting…' : 'Reset Model'}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {voiceModelSelectionLocked ? (
          <Text style={styles.helperText}>
            Model selection is locked by EXPO_PUBLIC_SHERPA_ASR_MODEL_DIR / MODEL_ID.
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: spacing.lg,
  },
  sectionCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    padding: spacing.lg,
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  headerCopy: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd + 1,
    fontWeight: '700',
  },
  helperText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 17,
  },
  statusPill: {
    alignItems: 'center',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  statusDot: {
    borderRadius: 4,
    height: 7,
    width: 7,
  },
  statusText: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  modelChoices: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  modelChoice: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    minWidth: 140,
    padding: spacing.md,
  },
  modelChoiceActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  modelName: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  modelNameActive: {
    color: colors.accent,
  },
  modelMeta: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
    marginTop: spacing.xs,
  },
  statusDetailCard: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    gap: spacing.xs + 2,
    padding: spacing.md,
  },
  statusDetailTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  statusMessage: {
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  statusOk: {
    color: colors.statusOk,
  },
  statusError: {
    color: colors.statusFail,
  },
  runtimeText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  progressTrack: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.pill,
    height: 6,
    overflow: 'hidden',
  },
  progressFill: {
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    height: '100%',
  },
  buttonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  compactButton: {
    flex: 1,
    minWidth: 130,
  },
  secondaryButton: {
    backgroundColor: colors.bgCardHover,
  },
  dangerButton: {
    backgroundColor: colors.statusFail + '33',
    borderColor: colors.statusFail + '70',
    borderWidth: 1,
  },
  disabledButton: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: fonts.sizeSm + 1,
    fontWeight: '700',
  },
});
