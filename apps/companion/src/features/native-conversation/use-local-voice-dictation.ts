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

  const sessionScopeRef = useRef(sessionScope);
  sessionScopeRef.current = sessionScope;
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
      sessionScope,
      draft,
      editable,
      composerVisible,
      focused,
      appState,
      canSendInput,
      hasUploadingAttachments,
      attachModalOpen,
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
      sessionScope,
      draft,
      editable,
      composerVisible,
      focused,
      appState,
      canSendInput,
      hasUploadingAttachments,
      attachModalOpen,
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
      transcribe: async (recording, modelId) => {
        if (!recording?.fileUri) {
          return {
            status: 'error',
            transcript: '',
            message: 'Recording stopped without producing an audio file.',
          };
        }
        return transcribeVoiceInstructionFile(recording.fileUri, modelId);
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
        needsModelSetup: readiness.needsModelSetup,
        runtimeUnavailable: readiness.runtimeUnavailable,
      }),
    [
      sessionState.phase,
      editable,
      attachModalOpen,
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
