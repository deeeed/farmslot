import type { StartRecordingErrorCode } from '@siteed/audio-studio';

import type { VoiceAsrModelSource, VoiceAsrSetupModelStatus } from '../../lib/voice-asr-models';

import {
  buildGatewayDictationRecordingConfig,
  type GatewayCompressedRecordingConfig,
  type GatewayRecordingResultLike,
  type ResolvedVoiceDictationMode,
} from './gateway-voice-dictation';
import {
  buildDictationTempFilename,
  DICTATION_TEMP_FILE_EXTENSIONS,
  formatStartRecordingError,
  isAbandonedDictationAudioFile,
  isMissingFileError,
  isVoiceDictationActive,
  type LocalVoiceDictationPhase,
  mergeDictatedTranscript,
  resolveLocalVoiceReadiness,
} from './local-voice-dictation';

/**
 * App-wide set of WAV filenames (e.g. `farmslot-voice-dictation-123-1.wav`) currently owned
 * by an active recording, in-flight stop, or transcription across any mounted composer instance.
 * Prevents mounting a second composer from sweeping another composer's live recording.
 */
const liveDictationFilenames = new Set<string>();

export interface DictationRecordingResult extends GatewayRecordingResultLike {
  fileUri?: string;
}

export interface DictationRecorderAdapter {
  startRecording: (
    config: DictationRecordingConfig | GatewayCompressedRecordingConfig,
  ) => Promise<unknown>;
  stopRecording: () => Promise<DictationRecordingResult | null | undefined>;
}

export interface DictationRecordingConfig {
  sampleRate: 16000;
  channels: 1;
  encoding: 'pcm_16bit';
  intervalAnalysis: 100;
  segmentDurationMs: 100;
  keepAwake: false;
  showNotification: false;
  enableProcessing: true;
  keepFullAnalysis: false;
  filename: string;
  android: { audioSource: 'voiceRecognition' };
  output: { primary: { enabled: true } };
}

export interface DictationModelSnapshot {
  model: { id: string; name: string };
  status: VoiceAsrSetupModelStatus;
  source: VoiceAsrModelSource;
  progress: number | null;
  message: string;
}

export interface DictationRuntimeSnapshot {
  available: boolean;
  message: string;
}

export interface DictationPermissionResult {
  granted: boolean;
  blocked?: boolean;
  message?: string;
}

export interface DictationTranscriptResult {
  status: 'transcript_ready' | 'model_unavailable' | 'error';
  transcript: string;
  message: string;
}

export interface LocalVoiceDictationSessionState {
  phase: LocalVoiceDictationPhase;
  statusMessage: string | null;
  permissionBlocked: boolean;
  downloadProgress: number | null;
  runtimeState: DictationRuntimeSnapshot | null;
  modelState: DictationModelSnapshot | null;
}

export type DictationAppState = 'active' | 'inactive' | 'background';

export interface LocalVoiceDictationContext {
  sessionScope: string;
  draft: string;
  editable: boolean;
  composerVisible: boolean;
  focused: boolean;
  appState?: DictationAppState;
  canSendInput: boolean;
  hasUploadingAttachments: boolean;
  attachModalOpen: boolean;
  voiceEngineMode?: ResolvedVoiceDictationMode;
  gatewayUnavailableReason?: string | null;
  gatewayMaxDurationSec?: number | null;
  onApplyDraft: (nextDraft: string, originSessionScope: string) => void;
  onAutoSendDraft: (nextDraft: string, originSessionScope: string) => Promise<void> | void;
}

export interface LocalVoiceDictationSessionDeps {
  getRecorder: () => DictationRecorderAdapter;
  getCurrentSessionScope?: () => string;
  classifyStartRecordingError?: (error: unknown) => StartRecordingErrorCode;
  getRuntimeState: () => Promise<DictationRuntimeSnapshot>;
  resolveSelectedModelId: (currentModelId: string) => Promise<string>;
  getModelState: (modelId: string) => Promise<DictationModelSnapshot>;
  downloadModel: (
    modelId: string,
    onState: (state: DictationModelSnapshot) => void,
  ) => Promise<DictationModelSnapshot>;
  ensurePermission: () => Promise<DictationPermissionResult>;
  transcribe: (
    recording: DictationRecordingResult | null | undefined,
    modelId: string,
  ) => Promise<DictationTranscriptResult>;
  transcribeGateway?: (
    recording: DictationRecordingResult | null | undefined,
  ) => Promise<DictationTranscriptResult>;
  getTempDirectory: () => string | null;
  listDirectory: (dirUri: string) => Promise<string[]>;
  deleteFile: (fileUri: string) => Promise<void>;
  triggerHaptic: () => Promise<void>;
  warn: (message: string, ...args: unknown[]) => void;
  now: () => number;
  initialModelId: string;
  onStateChange: (state: LocalVoiceDictationSessionState) => void;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isExpectedAlreadyStoppedError(error: unknown): boolean {
  return /not recording|no active recording|already stopped/i.test(getErrorMessage(error));
}

function joinDirUri(dirUri: string, filename: string): string {
  return dirUri.endsWith('/') ? `${dirUri}${filename}` : `${dirUri}/${filename}`;
}

export interface LocalVoiceDictationSession {
  getState: () => LocalVoiceDictationSessionState;
  updateContext: (next: LocalVoiceDictationContext) => void;
  handleAppStateChange: (nextAppState: DictationAppState) => void;
  initialize: () => Promise<void>;
  refreshModelState: () => Promise<DictationModelSnapshot>;
  sweepAbandonedTempFiles: () => Promise<number>;
  start: () => Promise<void>;
  stop: (autoSend: boolean) => Promise<void>;
  toggle: () => Promise<void>;
  cancel: () => Promise<void>;
  downloadModel: () => Promise<void>;
  dismissStatus: () => void;
  dispose: () => Promise<void>;
}

export function createLocalVoiceDictationSession(
  initialContext: LocalVoiceDictationContext,
  deps: LocalVoiceDictationSessionDeps,
): LocalVoiceDictationSession {
  let context = initialContext;
  let state: LocalVoiceDictationSessionState = {
    phase: 'idle',
    statusMessage: null,
    permissionBlocked: false,
    downloadProgress: null,
    runtimeState: null,
    modelState: null,
  };

  let disposed = false;
  let recording = false;
  let busy = false;
  let downloading = false;
  let operationId = 0;
  let currentModelId = deps.initialModelId;
  let activeRecordingMode: ResolvedVoiceDictationMode = 'device';
  let activeRecordingModelId: string | null = null;
  let activeRecordingSessionScope: string | null = null;
  let activeRecordingFilename: string | null = null;
  let inFlightStartAttempt: Promise<void> | null = null;
  let pendingRecorderCleanup: Promise<void> | null = null;

  function readLiveSessionScope(): string {
    return deps.getCurrentSessionScope ? deps.getCurrentSessionScope() : context.sessionScope;
  }

  function reserveLiveFilename(baseFilename: string): void {
    activeRecordingFilename = baseFilename;
    for (const ext of DICTATION_TEMP_FILE_EXTENSIONS) {
      liveDictationFilenames.add(`${baseFilename}${ext}`);
    }
  }

  function releaseLiveFilename(baseFilename: string | null): void {
    if (!baseFilename) return;
    for (const ext of DICTATION_TEMP_FILE_EXTENSIONS) {
      liveDictationFilenames.delete(`${baseFilename}${ext}`);
    }
    if (activeRecordingFilename === baseFilename) {
      activeRecordingFilename = null;
    }
  }

  function trackRecorderCleanup(task: Promise<void>): Promise<void> {
    const previous = pendingRecorderCleanup ?? Promise.resolve();
    const chained = previous.then(() => task);
    pendingRecorderCleanup = chained;
    void chained.finally(() => {
      if (pendingRecorderCleanup === chained) {
        pendingRecorderCleanup = null;
      }
    });
    return chained;
  }

  function setState(patch: Partial<LocalVoiceDictationSessionState>) {
    state = { ...state, ...patch };
    if (!disposed) {
      deps.onStateChange(state);
    }
  }

  async function safeDeleteTempFile(fileUri: string): Promise<void> {
    try {
      await deps.deleteFile(fileUri);
    } catch (cause) {
      // ENOENT means the temp file was already removed before cleanup ran.
      if (isMissingFileError(cause)) return;
      deps.warn('[voice-dictation] Failed to delete temp audio file:', fileUri, cause);
    }
  }

  async function safeDeleteRecordingFiles(
    result: DictationRecordingResult | null | undefined,
  ): Promise<void> {
    const uris = new Set<string>();
    if (result?.fileUri) uris.add(result.fileUri);
    if (result?.compression?.compressedFileUri) uris.add(result.compression.compressedFileUri);
    for (const uri of uris) {
      await safeDeleteTempFile(uri);
    }
  }

  async function safeStopAndDeleteRecorder(baseFilename: string | null): Promise<void> {
    try {
      const result = await deps.getRecorder().stopRecording();
      await safeDeleteRecordingFiles(result);
    } catch (cause) {
      // Recorder may already have stopped on OS interruption or concurrent shutdown.
      if (isExpectedAlreadyStoppedError(cause)) return;
      deps.warn('[voice-dictation] Failed to stop active recording during cleanup:', cause);
    } finally {
      releaseLiveFilename(baseFilename);
    }
  }

  function safeTriggerHaptic(): void {
    void deps.triggerHaptic().catch((cause) => {
      // Haptics are optional tactile feedback and unavailable on some simulators/devices.
      deps.warn('[voice-dictation] Haptics feedback unavailable:', cause);
    });
  }

  async function refreshModelState(): Promise<DictationModelSnapshot> {
    const resolvedModelId = await deps.resolveSelectedModelId(currentModelId);
    const nextModelState = await deps.getModelState(resolvedModelId);
    currentModelId = nextModelState.model.id;
    if (!disposed) {
      const patch: Partial<LocalVoiceDictationSessionState> = { modelState: nextModelState };
      if (nextModelState.status === 'ready' && state.phase === 'model_unavailable') {
        patch.phase = 'idle';
        patch.statusMessage = null;
      }
      setState(patch);
    }
    return nextModelState;
  }

  async function sweepAbandonedTempFiles(): Promise<number> {
    const tempDir = deps.getTempDirectory();
    if (!tempDir) return 0;
    let entries: string[];
    try {
      entries = await deps.listDirectory(tempDir);
    } catch (cause) {
      // Directory may not exist yet before the first recording.
      if (isMissingFileError(cause)) return 0;
      deps.warn('[voice-dictation] Failed to scan temp audio directory:', tempDir, cause);
      return 0;
    }

    let removedCount = 0;
    for (const entry of entries) {
      if (liveDictationFilenames.has(entry)) continue;
      if (!isAbandonedDictationAudioFile(entry, activeRecordingFilename)) continue;
      await safeDeleteTempFile(joinDirUri(tempDir, entry));
      removedCount += 1;
    }
    return removedCount;
  }

  async function discardActive(): Promise<void> {
    operationId += 1;
    busy = false;
    const wasRecording = recording;
    const inFlightStart = inFlightStartAttempt;
    const filenameToClean = activeRecordingFilename;
    recording = false;
    activeRecordingModelId = null;
    activeRecordingSessionScope = null;
    if (!disposed && !downloading) {
      setState({
        phase: 'idle',
        statusMessage: null,
        permissionBlocked: false,
      });
    }
    if (wasRecording) {
      activeRecordingFilename = null;
      await trackRecorderCleanup(safeStopAndDeleteRecorder(filenameToClean));
      return;
    }
    if (inFlightStart) {
      // Reserve teardown until the in-flight startRecording resolves and stops itself cleanly.
      await trackRecorderCleanup(inFlightStart);
      return;
    }
    releaseLiveFilename(filenameToClean);
  }

  async function initialize(): Promise<void> {
    try {
      const nextRuntime = await deps.getRuntimeState();
      if (!disposed) {
        setState({ runtimeState: nextRuntime });
      }
    } catch (cause) {
      if (!disposed) {
        setState({
          runtimeState: {
            available: false,
            message: `Sherpa native runtime check failed: ${getErrorMessage(cause)}.`,
          },
        });
      }
    }
    try {
      await refreshModelState();
    } catch (cause) {
      deps.warn('[voice-dictation] Initial voice model probe failed:', cause);
    }
    await sweepAbandonedTempFiles();
  }

  async function start(): Promise<void> {
    if (busy || recording || downloading || disposed) return;
    if (
      !context.editable ||
      !context.composerVisible ||
      !context.focused ||
      (context.appState !== undefined && context.appState !== 'active') ||
      context.attachModalOpen
    ) {
      return;
    }

    const opId = ++operationId;
    const originSessionScope = readLiveSessionScope();
    const selectedMode: ResolvedVoiceDictationMode =
      context.voiceEngineMode === 'gateway' ? 'gateway' : 'device';
    busy = true;
    setState({
      phase: 'preparing',
      statusMessage: 'Preparing microphone…',
      permissionBlocked: false,
    });

    let startedFilename: string | null = null;
    try {
      let resolvedDeviceModelId: string | null = null;
      if (selectedMode === 'gateway') {
        if (context.gatewayUnavailableReason) {
          setState({
            phase: 'error',
            statusMessage: context.gatewayUnavailableReason,
          });
          return;
        }
      } else {
        let currentRuntime = state.runtimeState;
        if (!currentRuntime) {
          currentRuntime = await deps.getRuntimeState();
          if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
            return;
          }
          setState({ runtimeState: currentRuntime });
        }

        // Always verify live model availability on disk before opening the microphone so a model
        // deleted or switched in Settings is never treated as stale-ready.
        const freshModelState = await refreshModelState();
        if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
          return;
        }

        const readiness = resolveLocalVoiceReadiness({
          runtimeReady: currentRuntime.available,
          runtimeMessage: currentRuntime.message,
          modelStatus: freshModelState.status,
          modelName: freshModelState.model.name,
          modelMessage: freshModelState.message,
        });
        if (readiness.needsModelSetup) {
          setState({
            phase: 'model_unavailable',
            statusMessage: readiness.message,
          });
          return;
        }
        if (!readiness.ready) {
          setState({
            phase: 'error',
            statusMessage: readiness.message ?? 'On-device voice dictation is unavailable.',
          });
          return;
        }
        resolvedDeviceModelId = freshModelState.model.id;
      }

      const permission = await deps.ensurePermission();
      if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
        return;
      }
      if (!permission.granted) {
        setState({
          phase: 'permission_denied',
          permissionBlocked: Boolean(permission.blocked),
          statusMessage:
            permission.message ?? 'Microphone permission is required for voice dictation.',
        });
        return;
      }

      // Wait for any canceled recording's stop+delete teardown before re-opening the native mic.
      while (pendingRecorderCleanup) {
        const cleanup = pendingRecorderCleanup;
        await cleanup;
        if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
          return;
        }
      }

      const filename = buildDictationTempFilename(deps.now(), opId);
      startedFilename = filename;
      reserveLiveFilename(filename);

      const config: DictationRecordingConfig | GatewayCompressedRecordingConfig =
        selectedMode === 'gateway'
          ? buildGatewayDictationRecordingConfig({
              filename,
              maxDurationSec: context.gatewayMaxDurationSec,
              onRecordingStopped: (stoppedRecording, reason) => {
                if (reason === 'maxDuration') {
                  void finishRecording(false, stoppedRecording);
                }
              },
            })
          : {
              sampleRate: 16000,
              channels: 1,
              encoding: 'pcm_16bit',
              intervalAnalysis: 100,
              segmentDurationMs: 100,
              keepAwake: false,
              showNotification: false,
              enableProcessing: true,
              keepFullAnalysis: false,
              filename,
              android: { audioSource: 'voiceRecognition' },
              output: { primary: { enabled: true } },
            };

      // Start directly without a separate prepareRecording() call so cancellation never leaves
      // native audio hardware prepared with stale config. Track the start+late-stop promise so a
      // rapid restart after cancel awaits complete teardown first.
      let startFailure: unknown = null;
      let startedAndKept = false;
      const attempt = (async () => {
        try {
          await deps.getRecorder().startRecording(config);
        } catch (cause) {
          startFailure = cause;
          releaseLiveFilename(filename);
          return;
        }
        if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
          await safeStopAndDeleteRecorder(filename);
          return;
        }
        startedAndKept = true;
      })();
      inFlightStartAttempt = attempt;
      try {
        await attempt;
      } finally {
        if (inFlightStartAttempt === attempt) {
          inFlightStartAttempt = null;
        }
      }

      if (startFailure !== null) {
        releaseLiveFilename(startedFilename);
        activeRecordingModelId = null;
        activeRecordingSessionScope = null;
        if (opId === operationId && !disposed) {
          const errorCode: StartRecordingErrorCode = deps.classifyStartRecordingError
            ? deps.classifyStartRecordingError(startFailure)
            : 'START_FAILED';
          setState({
            phase: errorCode === 'PERMISSION_DENIED' ? 'permission_denied' : 'error',
            permissionBlocked: false,
            statusMessage: formatStartRecordingError(errorCode, getErrorMessage(startFailure)),
          });
        }
        return;
      }
      if (!startedAndKept) {
        return;
      }

      recording = true;
      activeRecordingMode = selectedMode;
      activeRecordingModelId = resolvedDeviceModelId;
      activeRecordingSessionScope = originSessionScope;
      safeTriggerHaptic();
      setState({
        phase: 'recording',
        statusMessage: null,
      });
    } catch (cause) {
      releaseLiveFilename(startedFilename);
      activeRecordingModelId = null;
      activeRecordingSessionScope = null;
      if (opId === operationId && !disposed) {
        setState({
          phase: 'error',
          statusMessage: `Could not start dictation: ${getErrorMessage(cause)}`,
        });
      }
    } finally {
      if (opId === operationId) {
        busy = false;
      }
    }
  }

  async function finishRecording(
    autoSend: boolean,
    preStoppedRecording?: DictationRecordingResult | null,
  ): Promise<void> {
    if (!recording || busy || disposed) return;
    const opId = ++operationId;
    busy = true;
    recording = false;
    const pinnedMode = activeRecordingMode;
    const pinnedModelId = activeRecordingModelId ?? currentModelId;
    const originSessionScope = activeRecordingSessionScope ?? readLiveSessionScope();
    const filenameToRelease = activeRecordingFilename;
    activeRecordingModelId = null;
    activeRecordingSessionScope = null;

    setState({
      phase: 'transcribing',
      statusMessage: autoSend
        ? 'Transcribing & sending…'
        : pinnedMode === 'gateway'
          ? 'Transcribing via gateway…'
          : 'Transcribing locally…',
    });
    safeTriggerHaptic();

    let resultRecording: DictationRecordingResult | null | undefined = preStoppedRecording;
    try {
      if (preStoppedRecording === undefined) {
        resultRecording = await deps.getRecorder().stopRecording();
      }
      if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
        if (opId === operationId && !disposed) {
          setState({ phase: 'idle', statusMessage: null, permissionBlocked: false });
        }
        return;
      }

      const result =
        pinnedMode === 'gateway'
          ? deps.transcribeGateway
            ? await deps.transcribeGateway(resultRecording)
            : {
                status: 'error' as const,
                transcript: '',
                message: 'Gateway voice transcription is unavailable.',
              }
          : await deps.transcribe(resultRecording, pinnedModelId);
      if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
        if (opId === operationId && !disposed) {
          setState({ phase: 'idle', statusMessage: null, permissionBlocked: false });
        }
        return;
      }

      if (result.status === 'transcript_ready' && result.transcript.trim()) {
        const merged = mergeDictatedTranscript(context.draft, result.transcript);
        setState({
          phase: 'idle',
          statusMessage: null,
          permissionBlocked: false,
        });
        if (autoSend && context.canSendInput && !context.hasUploadingAttachments) {
          await context.onAutoSendDraft(merged, originSessionScope);
        } else {
          context.onApplyDraft(merged, originSessionScope);
        }
        return;
      }

      if (result.status === 'model_unavailable') {
        setState({
          phase: 'model_unavailable',
          statusMessage: result.message,
        });
        return;
      }

      setState({
        phase: 'error',
        statusMessage: result.message || 'No speech detected. Try again.',
      });
    } catch (cause) {
      if (opId === operationId && !disposed && readLiveSessionScope() === originSessionScope) {
        setState({
          phase: 'error',
          statusMessage: `Transcription failed: ${getErrorMessage(cause)}`,
        });
      }
    } finally {
      await safeDeleteRecordingFiles(resultRecording);
      releaseLiveFilename(filenameToRelease);
      if (opId === operationId) {
        busy = false;
      }
    }
  }

  async function stop(autoSend: boolean): Promise<void> {
    await finishRecording(autoSend);
  }

  async function downloadModel(): Promise<void> {
    if (downloading || recording || busy || disposed) return;
    if (state.modelState?.source === 'configured') return;
    downloading = true;
    setState({
      phase: 'downloading',
      downloadProgress: 0,
      statusMessage: `Downloading ${state.modelState?.model.name ?? 'voice model'}…`,
      permissionBlocked: false,
    });
    try {
      const targetModelId = await deps.resolveSelectedModelId(currentModelId);
      currentModelId = targetModelId;
      const finalState = await deps.downloadModel(targetModelId, (progressState) => {
        if (disposed) return;
        setState({
          phase: 'downloading',
          modelState: progressState,
          downloadProgress: progressState.progress,
          statusMessage: progressState.message,
        });
      });
      currentModelId = finalState.model.id;
      if (disposed) return;
      if (finalState.status === 'ready') {
        setState({
          phase: 'idle',
          modelState: finalState,
          downloadProgress: null,
          statusMessage: null,
        });
      } else {
        setState({
          phase: 'model_unavailable',
          modelState: finalState,
          downloadProgress: null,
          statusMessage: finalState.message,
        });
      }
    } catch (cause) {
      if (!disposed) {
        setState({
          phase: 'model_unavailable',
          downloadProgress: null,
          statusMessage: `Download failed: ${getErrorMessage(cause)}`,
        });
      }
    } finally {
      downloading = false;
    }
  }

  function handleAppStateChange(nextAppState: DictationAppState): void {
    context = { ...context, appState: nextAppState };
    const hasActiveDictation = recording || busy || isVoiceDictationActive(state.phase);
    if (!hasActiveDictation) return;
    if (nextAppState === 'background') {
      void discardActive();
      return;
    }
    // On iOS, the system microphone permission alert briefly moves AppState to 'inactive'
    // while phase === 'preparing' is awaiting ensurePermission(). Keep that flow alive so
    // tapping Allow proceeds into recording, while still canceling active/starting recordings.
    if (nextAppState === 'inactive' && (recording || inFlightStartAttempt !== null)) {
      void discardActive();
    }
  }

  function updateContext(next: LocalVoiceDictationContext): void {
    const prev = context;
    context = next;

    const sessionChanged = prev.sessionScope !== next.sessionScope;
    const lostVisibilityOrFocus = !next.focused || !next.composerVisible;
    const modalOpened = next.attachModalOpen;
    const hasActiveDictation = recording || busy || isVoiceDictationActive(state.phase);

    if (sessionChanged) {
      if (hasActiveDictation || (state.phase !== 'idle' && state.phase !== 'downloading')) {
        void discardActive();
      }
      return;
    }

    if ((lostVisibilityOrFocus || modalOpened) && hasActiveDictation) {
      void discardActive();
      return;
    }

    if (next.appState && next.appState !== 'active' && hasActiveDictation) {
      handleAppStateChange(next.appState);
      return;
    }

    if (!prev.focused && next.focused && !downloading) {
      void refreshModelState().catch((cause) => {
        deps.warn('[voice-dictation] Focus voice model refresh failed:', cause);
      });
    }
  }

  function dismissStatus(): void {
    if (recording || busy || downloading) return;
    setState({
      phase: 'idle',
      statusMessage: null,
      permissionBlocked: false,
      downloadProgress: null,
    });
  }

  async function dispose(): Promise<void> {
    disposed = true;
    await discardActive();
  }

  return {
    getState: () => state,
    updateContext,
    handleAppStateChange,
    initialize,
    refreshModelState,
    sweepAbandonedTempFiles,
    start,
    stop,
    toggle: () => (recording ? stop(false) : start()),
    cancel: discardActive,
    downloadModel,
    dismissStatus,
    dispose,
  };
}
