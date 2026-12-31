import AsyncStorage from '@react-native-async-storage/async-storage';
import { startRecordingErrorCode, useAudioRecorder } from '@siteed/audio-studio';
import type { WaveformPoint } from '@siteed/audio-ui';
import * as FileSystem from 'expo-file-system/legacy';
import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import type { VoiceTranscriptionContext } from '@farmslot/protocol/voice';

import { ensureMicrophonePermission } from '../../lib/audio-permissions';
import {
  downloadVoiceAsrModel,
  getConfiguredSherpaAsrModelId,
  getPreferredVoiceAsrModelId,
  getVoiceAsrModelState,
  getVoiceCopilotRuntimeState,
  resolveVoiceAsrModelPreference,
  VOICE_MODEL_STORAGE_KEY,
} from '../../lib/voice-copilot';
import { useConnectionStore } from '../../store/connection';
import { useVoiceClipOwner } from '../voice-clips/use-voice-clips';
import type { VoiceClipHeldDraft } from '../voice-clips/voice-clip';
import { normalizeFileUri } from '../voice-clips/voice-clip-records';
import { voiceClips } from '../voice-clips/voice-clips';

import { activeMic } from './active-mic';
import {
  extractRecordedAudioAsset,
  normalizeVoiceDictationEngine,
  resolveEffectiveVoiceDictationEngine,
  subscribeVoiceDictationEngine,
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
  type FinishedDictation,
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
  /** What is dictated into. Changing it ends a recording. */
  sessionScope: string;
  /** Whose clips the recordings join, when that is wider than `sessionScope`. */
  clipScope?: string;
  clipField?: string;
  editable: boolean;
  composerVisible: boolean;
  canSendInput: boolean;
  hasUploadingAttachments: boolean;
  attachModalOpen: boolean;
  focused?: boolean;
  /** Takes what the composer holds, for Stop & Send. Not needed where that is not offered. */
  onHoldComposer?: () => VoiceClipHeldDraft;
  /** What was taken is saved with the recording now. */
  onComposerKept?: (held: VoiceClipHeldDraft) => Promise<void>;
  /** What the speaker is likely to say, read when a recording starts. */
  voiceContext?: () => VoiceTranscriptionContext;
}

export interface LocalVoiceDictationController {
  /** The saved engine choice is read, so a recording started now uses it. */
  engineKnown: boolean;
  phase: LocalVoiceDictationPhase;
  statusMessage: string | null;
  permissionBlocked: boolean;
  downloadProgress: number | null;
  canDownloadInline: boolean;
  elapsedMs: number;
  waveformBars: WaveformPoint[];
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

/** Hands a finished recording to the app's clip store, which outlives this screen. */
async function keepDictation(
  dictation: FinishedDictation,
  onComposerKept: (held: VoiceClipHeldDraft) => Promise<void>,
): Promise<void> {
  const { recording, held } = dictation;
  const asset = extractRecordedAudioAsset(recording);
  if (!asset && !held) throw new Error('Recording stopped without producing an audio file.');
  const id = await voiceClips.add({
    id: dictation.id ?? undefined,
    owner: dictation.owner,
    intent: dictation.autoSend ? 'send' : 'draft',
    engine: dictation.mode,
    modelId: dictation.modelId,
    fileUri: asset ? normalizeFileUri(asset.fileUri) : '',
    mimeType: asset?.mimeType ?? '',
    durationMs: dictation.durationMs,
    field: dictation.field,
    held,
    interruption: asset
      ? dictation.interruption
      : (dictation.interruption ?? 'The recording could not be saved.'),
  });
  // Its saved draft goes only once the clip's record holds it.
  if (held && !voiceClips.get(id)?.unsaved) await onComposerKept(held);
}

const holdNothing = (): VoiceClipHeldDraft => ({ draft: '', pastes: [], files: [] });
const keptNothing = async () => undefined;
const noContext = (): VoiceTranscriptionContext => ({});

const INITIAL_SESSION_STATE: LocalVoiceDictationSessionState = {
  phase: 'idle',
  statusMessage: null,
  permissionBlocked: false,
  downloadProgress: null,
  runtimeState: null,
  modelState: null,
};

/** The saved engine choice, null until it is read. */
function useVoiceEnginePreference(): VoiceDictationEngine | null {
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
  return enginePreference;
}

export function useLocalVoiceDictation({
  sessionScope,
  clipScope = sessionScope,
  clipField,
  editable,
  composerVisible,
  canSendInput,
  hasUploadingAttachments,
  attachModalOpen,
  focused = true,
  onHoldComposer = holdNothing,
  onComposerKept = keptNothing,
  voiceContext = noContext,
}: UseLocalVoiceDictationOptions): LocalVoiceDictationController {
  const audioRecorder = useAudioRecorder();
  const audioRecorderRef = useRef(audioRecorder);
  audioRecorderRef.current = audioRecorder;

  const connectionStatus = useConnectionStore((state) => state.status);
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const gatewayVoiceStt = useConnectionStore((state) => state.gatewayVoiceStt);
  // Scope dictation sessions to the active gateway URL + authority epoch as well as conversation
  // scope, so switching profiles ends a recording: the clip stays with the profile it was made on.
  const boundSessionScope = `${gatewayUrl}|${authorityEpoch}|${sessionScope}`;
  const clipOwner = useVoiceClipOwner(clipScope);

  const enginePreference = useVoiceEnginePreference();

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
  const onHoldComposerRef = useRef(onHoldComposer);
  onHoldComposerRef.current = onHoldComposer;
  const onComposerKeptRef = useRef(onComposerKept);
  onComposerKeptRef.current = onComposerKept;
  const voiceContextRef = useRef(voiceContext);
  voiceContextRef.current = voiceContext;

  const [sessionState, setSessionState] =
    useState<LocalVoiceDictationSessionState>(INITIAL_SESSION_STATE);
  const [appState, setAppState] = useState<DictationAppState>(() =>
    normalizeAppState(AppState.currentState),
  );

  const buildContext = useCallback(
    (): LocalVoiceDictationContext => ({
      sessionScope: boundSessionScope,
      clipOwner,
      clipField,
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
    }),
    [
      boundSessionScope,
      clipOwner,
      clipField,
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
      mic: activeMic,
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
      holdComposer: () => onHoldComposerRef.current(),
      claimRecording: ({ id, mode, modelId, owner, field }) =>
        voiceClips.claim({
          id,
          owner,
          field,
          modelId,
          engine: mode,
          context: voiceContextRef.current(),
          fileUri: `${FileSystem.documentDirectory ?? ''}${id}`,
        }),
      dropClaim: (id) => voiceClips.dropClaim(id),
      keepRecording: (dictation) =>
        keepDictation(dictation, (held) => onComposerKeptRef.current(held)),
      ownsRecording: async (filename) => {
        try {
          await voiceClips.restore();
          return voiceClips.ownsFile(filename);
        } catch (cause) {
          console.warn('[voice-dictation] Kept a recording whose owner is unknown:', cause);
          return true;
        }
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
    engineKnown: enginePreference !== null,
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
