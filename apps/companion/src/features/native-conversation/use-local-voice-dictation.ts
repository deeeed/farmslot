import AsyncStorage from '@react-native-async-storage/async-storage';
import { type RecordingConfig, useAudioRecorder } from '@siteed/audio-studio';
import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ensureMicrophonePermission } from '../../lib/audio-permissions';
import { stopAndDeleteRecording } from '../../lib/native-attachments';
import {
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getVoiceAsrModelState,
  getVoiceCopilotRuntimeState,
  resolveVoiceAsrModelPreference,
  transcribeVoiceInstruction,
  VOICE_MODEL_STORAGE_KEY,
  type VoiceAsrModelState,
  type VoiceCopilotRuntimeState,
} from '../../lib/voice-copilot';

import {
  buildDictationWaveformBars,
  canStopAndSendDictation,
  isVoiceDictationActive,
  type LocalVoiceDictationPhase,
  type LocalVoiceMicButtonState,
  mergeDictatedTranscript,
  resolveLocalVoiceMicButtonState,
  resolveLocalVoiceReadiness,
  shouldShowVoiceDictationBar,
} from './local-voice-dictation';

const DICTATION_RECORDING_CONFIG: RecordingConfig = {
  sampleRate: 16000,
  channels: 1,
  encoding: 'pcm_16bit',
  intervalAnalysis: 100,
  segmentDurationMs: 100,
  keepAwake: false,
  showNotification: false,
  enableProcessing: true,
  keepFullAnalysis: false,
  output: { primary: { enabled: true } },
};

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UseLocalVoiceDictationOptions {
  sessionScope: string;
  draft: string;
  editable: boolean;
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
  dismissStatus: () => void;
}

export function useLocalVoiceDictation({
  sessionScope,
  draft,
  editable,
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

  const [phase, setPhase] = useState<LocalVoiceDictationPhase>('idle');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [permissionBlocked, setPermissionBlocked] = useState(false);
  const [runtimeState, setRuntimeState] = useState<VoiceCopilotRuntimeState | null>(null);
  const [modelState, setModelState] = useState<VoiceAsrModelState | null>(null);

  const mountedRef = useRef(true);
  const recordingRef = useRef(false);
  const busyRef = useRef(false);
  const operationIdRef = useRef(0);
  const runtimeStateRef = useRef<VoiceCopilotRuntimeState | null>(null);
  const modelStateRef = useRef<VoiceAsrModelState | null>(null);
  const modelIdRef = useRef<string>(getPreferredVoiceAsrModelId());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const attachModalOpenRef = useRef(attachModalOpen);
  attachModalOpenRef.current = attachModalOpen;
  const canSendInputRef = useRef(canSendInput);
  canSendInputRef.current = canSendInput;
  const hasUploadingAttachmentsRef = useRef(hasUploadingAttachments);
  hasUploadingAttachmentsRef.current = hasUploadingAttachments;
  const onApplyDraftRef = useRef(onApplyDraft);
  onApplyDraftRef.current = onApplyDraft;
  const onAutoSendDraftRef = useRef(onAutoSendDraft);
  onAutoSendDraftRef.current = onAutoSendDraft;

  const deleteTempFile = useCallback(async (fileUri: string) => {
    try {
      await FileSystem.deleteAsync(fileUri, { idempotent: true });
    } catch {
      // Best-effort temp audio cleanup on device cache.
    }
  }, []);

  const refreshModelState = useCallback(async (): Promise<{
    modelId: string;
    state: VoiceAsrModelState;
  }> => {
    const configuredModelId = getConfiguredSherpaAsrModelId();
    const storedModelId = await AsyncStorage.getItem(VOICE_MODEL_STORAGE_KEY);
    const preference = resolveVoiceAsrModelPreference({
      configuredModelId,
      storedModelId,
      currentModelId: modelIdRef.current,
    });
    if (preference.shouldRemoveStoredPreference) {
      await AsyncStorage.removeItem(VOICE_MODEL_STORAGE_KEY);
    }
    const nextState = await getVoiceAsrModelState(preference.modelId);
    modelIdRef.current = preference.modelId;
    modelStateRef.current = nextState;
    if (mountedRef.current) {
      setModelState(nextState);
      if (nextState.status === 'ready') {
        setPhase((current) => (current === 'model_unavailable' ? 'idle' : current));
        setStatusMessage((current) => (current && current.includes('Settings') ? null : current));
      }
    }
    return { modelId: preference.modelId, state: nextState };
  }, []);

  const discardActiveDictation = useCallback(async () => {
    operationIdRef.current += 1;
    busyRef.current = false;
    const wasRecording = recordingRef.current;
    recordingRef.current = false;
    if (mountedRef.current) {
      setPhase('idle');
      setStatusMessage(null);
      setPermissionBlocked(false);
    }
    if (wasRecording) {
      try {
        await stopAndDeleteRecording(audioRecorderRef.current, deleteTempFile);
      } catch {
        // Recorder may already have stopped during session switch or unmount.
      }
    }
  }, [deleteTempFile]);

  // Initial runtime & model probe.
  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    void getVoiceCopilotRuntimeState()
      .then((nextRuntime) => {
        if (disposed) return;
        runtimeStateRef.current = nextRuntime;
        setRuntimeState(nextRuntime);
      })
      .catch((cause) => {
        if (disposed) return;
        const fallback: VoiceCopilotRuntimeState = {
          available: false,
          message: `Sherpa native runtime check failed: ${getErrorMessage(cause)}.`,
        };
        runtimeStateRef.current = fallback;
        setRuntimeState(fallback);
      });
    void refreshModelState().catch(() => {
      // Model readiness is re-checked on mic press with a clear inline message.
    });
    return () => {
      disposed = true;
      mountedRef.current = false;
      operationIdRef.current += 1;
      busyRef.current = false;
      if (recordingRef.current) {
        recordingRef.current = false;
        void stopAndDeleteRecording(audioRecorderRef.current, deleteTempFile).catch(() => {});
      }
    };
  }, [deleteTempFile, refreshModelState]);

  // Refresh ASR model availability whenever the conversation regains focus (e.g. after Settings).
  useEffect(() => {
    if (!focused) return;
    void refreshModelState().catch(() => {
      // Re-checked on mic press.
    });
  }, [focused, refreshModelState]);

  // Stop & discard active dictation when switching sessions.
  const previousScopeRef = useRef(sessionScope);
  useEffect(() => {
    if (previousScopeRef.current === sessionScope) return;
    previousScopeRef.current = sessionScope;
    void discardActiveDictation();
  }, [sessionScope, discardActiveDictation]);

  // Keep microphone mutually exclusive with the multimodal attachment picker modal.
  useEffect(() => {
    if (attachModalOpen && (recordingRef.current || busyRef.current)) {
      void discardActiveDictation();
    }
  }, [attachModalOpen, discardActiveDictation]);

  const startDictation = useCallback(async () => {
    if (busyRef.current || recordingRef.current) return;
    if (!editableRef.current || attachModalOpenRef.current) return;

    const opId = ++operationIdRef.current;
    busyRef.current = true;
    setPhase('preparing');
    setStatusMessage('Preparing microphone…');
    setPermissionBlocked(false);

    try {
      let currentRuntime = runtimeStateRef.current;
      if (!currentRuntime) {
        currentRuntime = await getVoiceCopilotRuntimeState();
        runtimeStateRef.current = currentRuntime;
        if (mountedRef.current) setRuntimeState(currentRuntime);
      }
      if (opId !== operationIdRef.current || !mountedRef.current) return;

      let currentModel = modelStateRef.current;
      if (!currentModel || currentModel.status !== 'ready') {
        const refreshed = await refreshModelState();
        currentModel = refreshed.state;
      }
      if (opId !== operationIdRef.current || !mountedRef.current) return;

      const readiness = resolveLocalVoiceReadiness({
        runtimeReady: currentRuntime.available,
        runtimeMessage: currentRuntime.message,
        modelStatus: currentModel?.status,
        modelName: currentModel?.model.name,
        modelMessage: currentModel?.message,
      });
      if (readiness.needsModelSetup) {
        setPhase('model_unavailable');
        setStatusMessage(readiness.message);
        return;
      }
      if (!readiness.ready) {
        setPhase('error');
        setStatusMessage(readiness.message ?? 'On-device voice dictation is unavailable.');
        return;
      }

      const permission = await ensureMicrophonePermission();
      if (opId !== operationIdRef.current || !mountedRef.current) return;
      if (!permission.granted) {
        setPhase('permission_denied');
        setPermissionBlocked(permission.blocked);
        setStatusMessage(permission.message);
        return;
      }

      await audioRecorderRef.current.prepareRecording(DICTATION_RECORDING_CONFIG);
      if (opId !== operationIdRef.current || !mountedRef.current) return;

      await audioRecorderRef.current.startRecording(DICTATION_RECORDING_CONFIG);
      if (opId !== operationIdRef.current || !mountedRef.current) {
        await stopAndDeleteRecording(audioRecorderRef.current, deleteTempFile).catch(() => {});
        return;
      }

      recordingRef.current = true;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      setPhase('recording');
      setStatusMessage(null);
    } catch (cause) {
      if (opId === operationIdRef.current && mountedRef.current) {
        setPhase('error');
        setStatusMessage(`Could not start dictation: ${getErrorMessage(cause)}`);
      }
    } finally {
      if (opId === operationIdRef.current) {
        busyRef.current = false;
      }
    }
  }, [deleteTempFile, refreshModelState]);

  const stopAndTranscribe = useCallback(
    async (autoSend: boolean) => {
      if (!recordingRef.current || busyRef.current) return;
      const opId = ++operationIdRef.current;
      busyRef.current = true;
      recordingRef.current = false;

      if (mountedRef.current) {
        setPhase('transcribing');
        setStatusMessage(autoSend ? 'Transcribing & sending…' : 'Transcribing locally…');
      }
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      let recordedFileUri: string | null = null;
      try {
        const recording = await audioRecorderRef.current.stopRecording();
        recordedFileUri = recording?.fileUri ?? null;
        if (opId !== operationIdRef.current || !mountedRef.current) return;

        const result = await transcribeVoiceInstruction(recording, modelIdRef.current);
        if (opId !== operationIdRef.current || !mountedRef.current) return;

        if (result.status === 'transcript_ready' && result.transcript.trim()) {
          const merged = mergeDictatedTranscript(draftRef.current, result.transcript);
          setPhase('idle');
          setStatusMessage(null);
          setPermissionBlocked(false);
          if (autoSend && canSendInputRef.current && !hasUploadingAttachmentsRef.current) {
            await onAutoSendDraftRef.current(merged);
          } else {
            onApplyDraftRef.current(merged);
          }
          return;
        }

        if (result.status === 'model_unavailable') {
          setPhase('model_unavailable');
          setStatusMessage(result.message);
          return;
        }

        setPhase('error');
        setStatusMessage(result.message || 'No speech detected. Try again.');
      } catch (cause) {
        if (opId === operationIdRef.current && mountedRef.current) {
          setPhase('error');
          setStatusMessage(`Transcription failed: ${getErrorMessage(cause)}`);
        }
      } finally {
        if (recordedFileUri) {
          await deleteTempFile(recordedFileUri);
        }
        if (opId === operationIdRef.current) {
          busyRef.current = false;
        }
      }
    },
    [deleteTempFile],
  );

  const toggleDictation = useCallback(() => {
    if (recordingRef.current) {
      void stopAndTranscribe(false);
      return;
    }
    void startDictation();
  }, [startDictation, stopAndTranscribe]);

  const stopToDraft = useCallback(() => {
    void stopAndTranscribe(false);
  }, [stopAndTranscribe]);

  const stopAndSend = useCallback(() => {
    void stopAndTranscribe(true);
  }, [stopAndTranscribe]);

  const cancelDictation = useCallback(() => {
    void discardActiveDictation();
  }, [discardActiveDictation]);

  const dismissStatus = useCallback(() => {
    if (recordingRef.current || busyRef.current) return;
    setPhase('idle');
    setStatusMessage(null);
    setPermissionBlocked(false);
  }, []);

  const readiness = useMemo(
    () =>
      resolveLocalVoiceReadiness({
        runtimeReady: runtimeState?.available ?? null,
        runtimeMessage: runtimeState?.message,
        modelStatus: modelState?.status,
        modelName: modelState?.model.name,
        modelMessage: modelState?.message,
      }),
    [runtimeState, modelState],
  );

  const waveformBars = useMemo(
    () => buildDictationWaveformBars(audioRecorder.analysisData?.dataPoints),
    [audioRecorder.analysisData?.dataPoints],
  );

  const micButton = useMemo(
    () =>
      resolveLocalVoiceMicButtonState({
        phase,
        editable,
        attachModalOpen,
        needsModelSetup: readiness.needsModelSetup,
        runtimeUnavailable: readiness.runtimeUnavailable,
      }),
    [phase, editable, attachModalOpen, readiness.needsModelSetup, readiness.runtimeUnavailable],
  );

  return {
    phase,
    statusMessage,
    permissionBlocked,
    elapsedMs: audioRecorder.durationMs ?? 0,
    waveformBars,
    modelName: modelState?.model.name ?? null,
    active: isVoiceDictationActive(phase),
    showBar: shouldShowVoiceDictationBar(phase, statusMessage),
    canStopAndSend: canStopAndSendDictation({
      phase,
      canSendInput,
      hasUploadingAttachments,
    }),
    micButton,
    toggleDictation,
    stopToDraft,
    stopAndSend,
    cancelDictation,
    dismissStatus,
  };
}
