import AsyncStorage from '@react-native-async-storage/async-storage';
import { startRecordingErrorCode, useAudioRecorder } from '@siteed/audio-studio';
import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { ensureMicrophonePermission } from '../../lib/audio-permissions';
import {
  downloadVoiceAsrModel,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getVoiceAsrModelState,
  getVoiceCopilotRuntimeState,
  resolveVoiceAsrModelPreference,
  transcribeVoiceInstructionFile,
  VOICE_MODEL_STORAGE_KEY,
} from '../../lib/voice-copilot';
import { useConnectionStore } from '../../store/connection';

import {
  normalizeVoiceDictationEngine,
  resolveEffectiveVoiceDictationEngine,
  subscribeVoiceDictationEngine,
  transcribeAudioViaGateway,
  VOICE_DICTATION_ENGINE_STORAGE_KEY,
  type VoiceDictationEngine,
} from './gateway-voice-dictation';
import {
  buildDictationWaveformBars,
  canStopAndSendDictation,
  isVoiceDictationActive,
  type LocalVoiceDictationPhase,
  type LocalVoiceMicButtonState,
  resolveLocalVoiceMicButtonState,
  resolveLocalVoiceReadiness,
  shouldShowVoiceDictationBar,
} from './local-voice-dictation';
import {
  createLocalVoiceDictationSession,
  type DictationAppState,
  type LocalVoiceDictationContext,
  type LocalVoiceDictationSession,
  type LocalVoiceDictationSessionState,
} from './local-voice-dictation-session';

function normalizeAppState(state: string | null | undefined): DictationAppState {
  if (!state || state === 'active') return 'active';
  if (state === 'inactive') return 'inactive';
  return 'background';
}

export interface UseLocalVoiceDictationOptions {
  sessionScope: string;
  draft: string;
  editable: boolean;
  composerVisible: boolean;
  canSendInput: boolean;
  hasUploadingAttachments: boolean;
  attachModalOpen: boolean;
  focused?: boolean;
  onApplyDraft: (nextDraft: string) => void;
  onAutoSendDraft: (nextDraft: string) => Promise<void> | void;
}

export interface LocalVoiceDictationController {
  phase: LocalVoiceDictationPhase;
  statusMessage: string | null;
  permissionBlocked: boolean;
  downloadProgress: number | null;
  canDownloadInline: boolean;
  elapsedMs: number;
  waveformBars: number[];
  modelName: string | null;
  active: boolean;
  showBar: boolean;
  canStopAndSend: boolean;
  micButton: LocalVoiceMicButtonState;
  toggleDictation: () => void;
  stopToDraft: () => void;
  stopAndSend: () => void;
  cancelDictation: () => void;
  downloadVoiceModel: () => void;
  dismissStatus: () => void;
}

const INITIAL_SESSION_STATE: LocalVoiceDictationSessionState = {
  phase: 'idle',
  statusMessage: null,
  permissionBlocked: false,
  downloadProgress: null,
  runtimeState: null,
  modelState: null,
};

export function useLocalVoiceDictation({
  sessionScope,
  draft,
  editable,
  composerVisible,
  canSendInput,
  hasUploadingAttachments,
  attachModalOpen,
  focused = true,
  onApplyDraft,
  onAutoSendDraft,
}: UseLocalVoiceDictationOptions): LocalVoiceDictationController {
  const audioRecorder = useAudioRecorder();
  const audioRecorderRef = useRef(audioRecorder);
  audioRecorderRef.current = audioRecorder;

  const connectionStatus = useConnectionStore((state) => state.status);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const activeProfileHttpAuthHeaders = useConnectionStore(
    (state) => state.activeProfileHttpAuthHeaders,
  );
  const gatewayVoiceStt = useConnectionStore((state) => state.gatewayVoiceStt);
  const gatewayRef = useRef({
    gatewayUrl,
    authHeaders: activeProfileHttpAuthHeaders,
    capability: gatewayVoiceStt,
  });
  gatewayRef.current = {
    gatewayUrl,
    authHeaders: activeProfileHttpAuthHeaders,
    capability: gatewayVoiceStt,
  };
  // Scope dictation sessions to the active gateway URL + authority epoch as well as conversation
  // scope so switching profiles mid-recording discards the clip instead of uploading elsewhere.
  const boundSessionScope = `${gatewayUrl}|${authorityEpoch}|${sessionScope}`;

  // Fail closed to on-device until AsyncStorage confirms the user's saved engine preference so
  // an explicit 'device' privacy setting can never upload audio during startup or storage errors.
  const [enginePreference, setEnginePreference] = useState<VoiceDictationEngine | null>(null);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(VOICE_DICTATION_ENGINE_STORAGE_KEY)
      .then((stored) => {
        if (active) setEnginePreference(normalizeVoiceDictationEngine(stored));
      })
      .catch((cause) => {
        console.warn(
          '[voice-dictation] Failed to read voice engine preference; staying on-device:',
          cause,
        );
        if (active) setEnginePreference('device');
      });
    const unsub = subscribeVoiceDictationEngine((nextEngine) => {
      if (active) setEnginePreference(nextEngine);
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const effectiveEngine = useMemo(
    () =>
      resolveEffectiveVoiceDictationEngine({
        preference: enginePreference ?? 'device',
        connected: connectionStatus === 'connected',
        gatewayVoiceStt,
      }),
    [enginePreference, connectionStatus, gatewayVoiceStt],
  );

  const sessionScopeRef = useRef(boundSessionScope);
  sessionScopeRef.current = boundSessionScope;
  const onApplyDraftRef = useRef(onApplyDraft);
  onApplyDraftRef.current = onApplyDraft;
  const onAutoSendDraftRef = useRef(onAutoSendDraft);
  onAutoSendDraftRef.current = onAutoSendDraft;

  const [sessionState, setSessionState] =
    useState<LocalVoiceDictationSessionState>(INITIAL_SESSION_STATE);
  const [appState, setAppState] = useState<DictationAppState>(() =>
    normalizeAppState(AppState.currentState),
  );

  const buildContext = useCallback(
    (): LocalVoiceDictationContext => ({
      sessionScope: boundSessionScope,
      draft,
      editable,
      composerVisible,
      focused,
      appState,
      canSendInput,
      hasUploadingAttachments,
      attachModalOpen,
      voiceEngineMode: effectiveEngine.mode,
      gatewayUnavailableReason: effectiveEngine.unavailableReason,
      gatewayMaxDurationSec: gatewayVoiceStt?.maxDurationSec ?? null,
      onApplyDraft: (nextDraft, originSessionScope) => {
        if (sessionScopeRef.current !== originSessionScope) return;
        onApplyDraftRef.current(nextDraft);
      },
      onAutoSendDraft: async (nextDraft, originSessionScope) => {
        if (sessionScopeRef.current !== originSessionScope) return;
        await onAutoSendDraftRef.current(nextDraft);
      },
    }),
    [
      boundSessionScope,
      draft,
      editable,
      composerVisible,
      focused,
      appState,
      canSendInput,
      hasUploadingAttachments,
      attachModalOpen,
      effectiveEngine.mode,
      effectiveEngine.unavailableReason,
      gatewayVoiceStt?.maxDurationSec,
    ],
  );

  const sessionRef = useRef<LocalVoiceDictationSession | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = createLocalVoiceDictationSession(buildContext(), {
      getRecorder: () => audioRecorderRef.current,
      getCurrentSessionScope: () => sessionScopeRef.current,
      classifyStartRecordingError: startRecordingErrorCode,
      getRuntimeState: getVoiceCopilotRuntimeState,
      resolveSelectedModelId: async (currentModelId) => {
        const configuredModelId = getConfiguredSherpaAsrModelId();
        const storedModelId = await AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY);
        const preference = resolveVoiceAsrModelPreference({
          configuredModelId,
          storedModelId,
          currentModelId,
        });
        if (preference.shouldRemoveStoredPreference) {
          await AsyncStorage.removeItem(VOICE_MODEL_STORAGE_KEY);
        }
        return preference.modelId;
      },
      getModelState: (modelId) => getVoiceAsrModelState(modelId),
      downloadModel: (modelId, onState) => downloadVoiceAsrModel(modelId, onState),
      ensurePermission: ensureMicrophonePermission,
      transcribe: async (recording, modelId, signal) => {
        if (!recording?.fileUri) {
          return {
            status: 'error',
            transcript: '',
            message: 'Recording stopped without producing an audio file.',
          };
        }
        return transcribeVoiceInstructionFile(recording.fileUri, modelId, signal);
      },
      transcribeGateway: async (recording) => {
        const { gatewayUrl: currentUrl, authHeaders, capability } = gatewayRef.current;
        return transcribeAudioViaGateway({
          recording,
          gatewayWsUrl: currentUrl,
          authHeaders,
          capability,
          uploadBinary: async (url, fileUri, headers) => {
            const response = await FileSystem.uploadAsync(url, fileUri, {
              httpMethod: 'POST',
              uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
              headers,
            });
            return { status: response.status, body: response.body };
          },
          getFileSize: async (fileUri) => {
            try {
              const info = await FileSystem.getInfoAsync(fileUri);
              return info.exists && 'size' in info && typeof info.size === 'number'
                ? info.size
                : null;
            } catch {
              return null;
            }
          },
        });
      },
      getTempDirectory: () => FileSystem.documentDirectory,
      listDirectory: (dirUri) => FileSystem.readDirectoryAsync(dirUri),
      deleteFile: (fileUri) => FileSystem.deleteAsync(fileUri, { idempotent: true }),
      triggerHaptic: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
      warn: (message, ...args) => console.warn(message, ...args),
      now: () => Date.now(),
      initialModelId: getPreferredVoiceAsrModelId(),
      onStateChange: setSessionState,
    });
  }

  useEffect(() => {
    const session = sessionRef.current!;
    void session.initialize();
    const subscription = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      const normalized = normalizeAppState(nextState);
      setAppState(normalized);
      // ADR-033 foreground-only audio: release microphone on background/lock, while keeping
      // an in-progress OS microphone permission alert ('inactive' during 'preparing') alive.
      session.handleAppStateChange(normalized);
    });
    return () => {
      subscription.remove();
      void session.dispose();
    };
  }, []);

  useEffect(() => {
    sessionRef.current?.updateContext(buildContext());
  }, [buildContext]);

  const toggleDictation = useCallback(() => {
    void sessionRef.current?.toggle();
  }, []);

  const stopToDraft = useCallback(() => {
    void sessionRef.current?.stop(false);
  }, []);

  const stopAndSend = useCallback(() => {
    void sessionRef.current?.stop(true);
  }, []);

  const cancelDictation = useCallback(() => {
    void sessionRef.current?.cancel();
  }, []);

  const downloadVoiceModel = useCallback(() => {
    void sessionRef.current?.downloadModel();
  }, []);

  const dismissStatus = useCallback(() => {
    sessionRef.current?.dismissStatus();
  }, []);

  const readiness = useMemo(
    () =>
      resolveLocalVoiceReadiness({
        runtimeReady: sessionState.runtimeState?.available ?? null,
        runtimeMessage: sessionState.runtimeState?.message,
        modelStatus: sessionState.modelState?.status,
        modelName: sessionState.modelState?.model.name,
        modelMessage: sessionState.modelState?.message,
      }),
    [sessionState.runtimeState, sessionState.modelState],
  );

  const waveformBars = useMemo(
    () => buildDictationWaveformBars(audioRecorder.analysisData?.dataPoints),
    [audioRecorder.analysisData?.dataPoints],
  );

  const micButton = useMemo(
    () =>
      resolveLocalVoiceMicButtonState({
        phase: sessionState.phase,
        editable,
        attachModalOpen,
        needsModelSetup: effectiveEngine.mode === 'device' ? readiness.needsModelSetup : false,
        runtimeUnavailable:
          effectiveEngine.mode === 'device' ? readiness.runtimeUnavailable : false,
        voiceEngineMode: effectiveEngine.mode,
      }),
    [
      sessionState.phase,
      editable,
      attachModalOpen,
      effectiveEngine.mode,
      readiness.needsModelSetup,
      readiness.runtimeUnavailable,
    ],
  );

  return {
    phase: sessionState.phase,
    statusMessage: sessionState.statusMessage,
    permissionBlocked: sessionState.permissionBlocked,
    downloadProgress: sessionState.downloadProgress,
    canDownloadInline: sessionState.modelState?.source !== 'configured',
    elapsedMs: audioRecorder.durationMs ?? 0,
    waveformBars,
    modelName: sessionState.modelState?.model.name ?? null,
    active: isVoiceDictationActive(sessionState.phase),
    showBar: shouldShowVoiceDictationBar(sessionState.phase, sessionState.statusMessage),
    canStopAndSend: canStopAndSendDictation({
      phase: sessionState.phase,
      canSendInput,
      hasUploadingAttachments,
    }),
    micButton,
    toggleDictation,
    stopToDraft,
    stopAndSend,
    cancelDictation,
    downloadVoiceModel,
    dismissStatus,
  };
}
