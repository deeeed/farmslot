import { Asset } from 'expo-asset';
import { useEffect, useMemo, useState } from 'react';

import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import voiceAsrTestClipAssetModule from '../../../assets/asr/voice-command-status.wav';
import { colors } from '../../lib/theme';
import {
  downloadVoiceAsrModel,
  formatVoiceAsrSmokeTestResult,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getStoredVoiceAsrModelPreference,
  getVoiceAsrModelState,
  getVoiceCopilotRuntimeState,
  resetVoiceAsrModel,
  smokeTestVoiceAsrModelFile,
  VOICE_ASR_MODELS,
  type VoiceAsrModelState,
  type VoiceCopilotRuntimeState,
} from '../../lib/voice-copilot';
import {
  DEFAULT_VOICE_DICTATION_ENGINE,
  formatGatewayVoiceSttStatus,
  type VoiceDictationEngine,
} from '../native-conversation/gateway-voice-dictation';

import type { VoiceSettingsSheetBodyProps } from './components/VoiceSettingsSheetBody';
import { formatSettingsError } from './settings-errors';
import {
  readStoredVoiceModelId,
  readVoiceDictationEnginePreference,
  removeStoredVoiceModelId,
  saveStoredVoiceModelId,
  saveVoiceDictationEnginePreference,
} from './settings-storage';
import { summarizeVoiceAsrRow } from './settings-summary-model';
import { useMicrophonePermission } from './use-microphone-permission';

async function smokeTestVoiceModel(modelId: string): Promise<string> {
  const [asset] = await Asset.loadAsync(voiceAsrTestClipAssetModule);
  const fileUri = asset.localUri ?? asset.uri;
  if (!fileUri) throw new Error('Bundled ASR test clip did not resolve to a file URI.');
  const result = await smokeTestVoiceAsrModelFile(fileUri, modelId);
  return formatVoiceAsrSmokeTestResult(result);
}

/** A finished test replaces the model's own message with what the model heard. */
function hasVoiceModelNews(
  state: VoiceAsrModelState,
  message: string | null,
  failed: boolean,
): boolean {
  return state.status !== 'ready' || failed || (message !== null && message !== state.message);
}

/** Each engine has its own native library, so the runtime state follows the selected model. */
function useVoiceRuntimeState(modelId: string): VoiceCopilotRuntimeState | null {
  const [runtimeState, setRuntimeState] = useState<VoiceCopilotRuntimeState | null>(null);
  useEffect(() => {
    let disposed = false;
    setRuntimeState(null);
    getVoiceCopilotRuntimeState(modelId)
      .then((state) => {
        if (!disposed) setRuntimeState(state);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setRuntimeState({
            available: false,
            message: `Voice runtime check failed: ${formatSettingsError(error)}`,
          });
        }
      });
    return () => {
      disposed = true;
    };
  }, [modelId]);
  return runtimeState;
}

/** A failed setup may have removed files, so the last progress snapshot no longer holds. */
async function inspectFailedSetup(
  modelId: string,
  error: unknown,
): Promise<{ state: VoiceAsrModelState | null; message: string }> {
  const message = `Model setup failed: ${formatSettingsError(error)}`;
  try {
    return { state: await getVoiceAsrModelState(modelId), message };
  } catch (inspectError) {
    return {
      state: null,
      message: `${message} The model could not be checked: ${formatSettingsError(inspectError)}`,
    };
  }
}

export interface UseVoiceSettingsControllerInput {
  connected: boolean;
  gatewayVoiceStt: GatewayVoiceSttCapability | null;
}

export function useVoiceSettingsController({
  connected,
  gatewayVoiceStt,
}: UseVoiceSettingsControllerInput) {
  const configuredVoiceModelId = getConfiguredSherpaAsrModelId();
  const voiceModelSelectionLocked = Boolean(configuredVoiceModelId);
  const [voiceDictationEngine, setVoiceDictationEngine] = useState<VoiceDictationEngine>(
    DEFAULT_VOICE_DICTATION_ENGINE,
  );
  const [voiceEngineError, setVoiceEngineError] = useState<string | null>(null);
  const [selectedVoiceModelId, setSelectedVoiceModelId] = useState(getPreferredVoiceAsrModelId);
  const [voiceModelState, setVoiceModelState] = useState<VoiceAsrModelState | null>(null);
  const voiceRuntimeState = useVoiceRuntimeState(selectedVoiceModelId);
  const [isDownloadingVoiceModel, setIsDownloadingVoiceModel] = useState(false);
  const [isResettingVoiceModel, setIsResettingVoiceModel] = useState(false);
  const [isTestingVoiceAsr, setIsTestingVoiceAsr] = useState(false);
  // True until the stored choice is loaded, and while a new choice is being saved.
  const [isSelectingVoiceModel, setIsSelectingVoiceModel] = useState(true);
  const [voiceModelMessage, setVoiceModelMessage] = useState<string | null>(null);
  const [voiceModelMessageFailed, setVoiceModelMessageFailed] = useState(false);

  const microphone = useMicrophonePermission();

  const voiceRuntimePending = !voiceRuntimeState;
  const voiceRuntimeUnavailable = voiceRuntimeState?.available === false;
  // One action at a time, on one model: its result must not land on another model's status.
  const voiceModelWorking = isDownloadingVoiceModel || isResettingVoiceModel || isTestingVoiceAsr;
  const voiceModelBusy = voiceModelWorking || isSelectingVoiceModel;
  const voiceModelActionBlocked = voiceModelBusy || voiceRuntimePending || voiceRuntimeUnavailable;
  const selectedVoiceModel =
    voiceModelState?.model ??
    VOICE_ASR_MODELS.find((model) => model.id === selectedVoiceModelId) ??
    VOICE_ASR_MODELS[0];
  const voiceModelStatusLabel = voiceRuntimePending
    ? 'checking'
    : voiceRuntimeUnavailable
      ? 'runtime unavailable'
      : voiceModelState?.status === 'ready'
        ? 'ready'
        : voiceModelState?.status === 'downloading'
          ? 'downloading'
          : voiceModelState?.status === 'extracting'
            ? 'extracting'
            : voiceModelState?.status === 'incomplete'
              ? 'incomplete'
              : 'not downloaded';
  const voiceModelStatusColor =
    voiceModelState?.status === 'ready'
      ? colors.statusOk
      : voiceRuntimeUnavailable || voiceModelState?.status === 'incomplete'
        ? colors.statusFail
        : colors.statusWarn;
  const showVoiceModelStatusDetail = Boolean(
    voiceModelState &&
    (hasVoiceModelNews(voiceModelState, voiceModelMessage, voiceModelMessageFailed) ||
      voiceModelWorking),
  );

  const gatewayVoiceSttStatus = useMemo(
    () => formatGatewayVoiceSttStatus({ connected, gatewayVoiceStt }),
    [connected, gatewayVoiceStt],
  );

  const voiceAsrSummary = useMemo(
    () =>
      summarizeVoiceAsrRow({
        engine: voiceDictationEngine,
        gatewayVoiceSttReady: gatewayVoiceSttStatus.ready,
        voiceModelName: selectedVoiceModel.name,
        voiceModelStatus: voiceModelState?.status ?? null,
        voiceRuntimeAvailable: voiceRuntimeState?.available ?? null,
        voiceRuntimePending,
      }),
    [
      gatewayVoiceSttStatus.ready,
      selectedVoiceModel.name,
      voiceDictationEngine,
      voiceModelState?.status,
      voiceRuntimePending,
      voiceRuntimeState?.available,
    ],
  );

  useEffect(() => {
    let active = true;
    void readVoiceDictationEnginePreference()
      .then((engine) => {
        if (active) {
          setVoiceDictationEngine(engine);
          setVoiceEngineError(null);
        }
      })
      .catch((cause: unknown) => {
        if (active) {
          setVoiceDictationEngine('device');
          setVoiceEngineError(
            `Could not load dictation engine preference; using On-device (${formatSettingsError(cause)}).`,
          );
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSelectVoiceDictationEngine = async (engine: VoiceDictationEngine) => {
    const previous = voiceDictationEngine;
    setVoiceDictationEngine(engine);
    setVoiceEngineError(null);
    try {
      await saveVoiceDictationEnginePreference(engine);
    } catch (cause) {
      setVoiceDictationEngine(previous);
      setVoiceEngineError(
        `Could not save dictation engine preference: ${formatSettingsError(cause)}`,
      );
    }
  };

  useEffect(() => {
    let disposed = false;
    readStoredVoiceModelId()
      .then(async (storedModelId) => {
        if (disposed || !storedModelId || configuredVoiceModelId) return;
        const storedPreference = getStoredVoiceAsrModelPreference(storedModelId);
        if (storedPreference.modelId) {
          setSelectedVoiceModelId(storedPreference.modelId);
          return;
        }
        if (storedPreference.shouldRemove) {
          await removeStoredVoiceModelId();
          if (!disposed) {
            setVoiceModelMessage(storedPreference.message);
            setVoiceModelMessageFailed(false);
          }
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setVoiceModelMessage(
            `Failed to load voice model preference: ${formatSettingsError(error)}`,
          );
          setVoiceModelMessageFailed(true);
        }
      })
      .finally(() => {
        if (!disposed) setIsSelectingVoiceModel(false);
      });
    return () => {
      disposed = true;
    };
  }, [configuredVoiceModelId]);

  useEffect(() => {
    // The stored preference can replace the default while its state is still loading.
    let disposed = false;
    getVoiceAsrModelState(selectedVoiceModelId)
      .then((state) => {
        if (disposed) return;
        setVoiceModelState(state);
        setVoiceModelMessage(state.message);
        setVoiceModelMessageFailed(state.status !== 'ready');
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setVoiceModelMessage(
          `Failed to inspect transcription model: ${formatSettingsError(error)}`,
        );
        setVoiceModelMessageFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [selectedVoiceModelId]);

  const handleSelectVoiceModel = async (modelId: string) => {
    if (voiceModelSelectionLocked || voiceModelBusy) return;
    setIsSelectingVoiceModel(true);
    try {
      await saveStoredVoiceModelId(modelId);
      setSelectedVoiceModelId(modelId);
      setVoiceModelMessage(null);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      setVoiceModelMessage(`Failed to save voice model preference: ${formatSettingsError(error)}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsSelectingVoiceModel(false);
    }
  };

  const handleDownloadVoiceModel = async () => {
    if (voiceModelBusy) return;
    if (!voiceRuntimeState) {
      setVoiceModelMessage('Checking the voice runtime before downloading.');
      setVoiceModelMessageFailed(true);
      return;
    }
    if (!voiceRuntimeState.available) {
      setVoiceModelMessage(voiceRuntimeState.message);
      setVoiceModelMessageFailed(true);
      return;
    }
    setIsDownloadingVoiceModel(true);
    setVoiceModelMessageFailed(false);
    try {
      const state = await downloadVoiceAsrModel(selectedVoiceModelId, (nextState) => {
        setVoiceModelState(nextState);
        setVoiceModelMessage(nextState.message);
      });
      setVoiceModelState(state);
      setVoiceModelMessage(`Testing ${state.model.name} with bundled voice clip…`);
      const smokeTestSummary = await smokeTestVoiceModel(selectedVoiceModelId);
      setVoiceModelMessage(`Download OK. Test ${smokeTestSummary}`);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      const failure = await inspectFailedSetup(selectedVoiceModelId, error);
      if (failure.state) setVoiceModelState(failure.state);
      setVoiceModelMessage(failure.message);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsDownloadingVoiceModel(false);
    }
  };

  const handleResetVoiceModel = async () => {
    if (voiceModelBusy || !voiceModelState) return;
    setIsResettingVoiceModel(true);
    setVoiceModelMessageFailed(false);
    try {
      const state = await resetVoiceAsrModel(selectedVoiceModelId);
      setVoiceModelState(state);
      setVoiceModelMessage(state.message);
      setVoiceModelMessageFailed(state.status !== 'ready');
    } catch (error) {
      setVoiceModelMessage(`Reset failed: ${formatSettingsError(error)}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsResettingVoiceModel(false);
    }
  };

  const handleTestVoiceModel = async () => {
    if (voiceModelBusy) return;
    if (!voiceRuntimeState) {
      setVoiceModelMessage('Checking the voice runtime before testing.');
      setVoiceModelMessageFailed(true);
      return;
    }
    if (!voiceRuntimeState.available) {
      setVoiceModelMessage(voiceRuntimeState.message);
      setVoiceModelMessageFailed(true);
      return;
    }
    setIsTestingVoiceAsr(true);
    setVoiceModelMessageFailed(false);
    setVoiceModelMessage(`Testing ${voiceModelState?.model.name ?? selectedVoiceModelId}…`);
    try {
      const smokeTestSummary = await smokeTestVoiceModel(selectedVoiceModelId);
      setVoiceModelMessage(`Test OK: ${smokeTestSummary}`);
      setVoiceModelMessageFailed(false);
    } catch (error) {
      setVoiceModelMessage(`Test failed: ${formatSettingsError(error)}`);
      setVoiceModelMessageFailed(true);
    } finally {
      setIsTestingVoiceAsr(false);
    }
  };

  const voiceSheetBodyProps: VoiceSettingsSheetBodyProps = {
    selectedVoiceModel,
    selectedVoiceModelId,
    voiceModelState,
    voiceRuntimeState,
    voiceModelStatusLabel,
    voiceModelStatusColor,
    voiceModelSelectionLocked,
    voiceRuntimePending,
    voiceModelBusy,
    voiceModelActionBlocked,
    isDownloadingVoiceModel,
    isResettingVoiceModel,
    isTestingVoiceAsr,
    showVoiceModelStatusDetail,
    voiceModelMessage,
    voiceModelMessageFailed,
    microphoneTitle: microphone.microphoneSetupState.title,
    microphoneBody: microphone.microphoneSetupState.body,
    microphoneStatusLabel: microphone.microphoneStatusLabel,
    microphoneStatusColor: microphone.microphoneStatusColor,
    microphonePermissionMissing: microphone.microphonePermissionMissing,
    microphoneAttentionColor: microphone.microphoneAttentionColor,
    microphonePermissionMessage: microphone.microphonePermissionMessage,
    microphonePermissionFailed: microphone.microphonePermissionFailed,
    microphonePermissionActionLabel: microphone.microphonePermissionActionLabel,
    isRequestingMicrophonePermission: microphone.isRequestingMicrophonePermission,
    gatewayVoiceSttReady: gatewayVoiceSttStatus.ready,
    gatewayVoiceSttLabel: gatewayVoiceSttStatus.label,
    gatewayVoiceSttDetail: gatewayVoiceSttStatus.detail,
    onRequestMicrophonePermission: microphone.onRequestMicrophonePermission,
    onSelectVoiceModel: (modelId) => void handleSelectVoiceModel(modelId),
    onDownloadVoiceModel: () => void handleDownloadVoiceModel(),
    onTestVoiceModel: () => void handleTestVoiceModel(),
    onResetVoiceModel: () => void handleResetVoiceModel(),
  };

  return {
    voiceDictationEngine,
    voiceEngineError,
    gatewayVoiceSttStatus,
    onSelectVoiceDictationEngine: (engine: VoiceDictationEngine) =>
      void handleSelectVoiceDictationEngine(engine),
    microphoneCardProps: {
      visible: microphone.microphonePermissionMissing,
      blocked: microphone.microphoneSetupState.blocked,
      attentionColor: microphone.microphoneAttentionColor,
      title: microphone.microphoneSetupState.title,
      body: microphone.microphoneSetupState.body,
      actionLabel: microphone.microphonePermissionActionLabel,
      isRequesting: microphone.isRequestingMicrophonePermission,
      onRequestPermission: microphone.onRequestMicrophonePermission,
    },
    voiceAsrRowSummary: voiceAsrSummary.label,
    voiceSummaryTone: voiceAsrSummary.tone,
    voiceSheetBodyProps,
  };
}
