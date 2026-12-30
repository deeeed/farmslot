import type { StartRecordingErrorCode } from '@siteed/audio-studio';

import type { VoiceAsrModelSource, VoiceAsrSetupModelStatus } from '../../lib/voice-asr-models';
import type { VoiceClipHeldDraft, VoiceClipOwner } from '../voice-clips/voice-clip';

import {
  buildDeviceDictationRecordingConfig,
  type DictationRecordingConfig,
} from './device-dictation-config';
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
  durationMs?: number;
}

/** A finished recording, handed over to be kept until its text is delivered. */
export interface FinishedDictation {
  /** Its claim, and its file name without the extension. */
  id: string | null;
  /** Null when the recorder failed: then only `held` is left to keep. */
  recording: DictationRecordingResult | null;
  durationMs: number;
  mode: ResolvedVoiceDictationMode;
  modelId: string | null;
  autoSend: boolean;
  owner: VoiceClipOwner;
  field?: string;
  /** What the composer held when Stop & Send was pressed. */
  held: VoiceClipHeldDraft | null;
  /** Why it ended, when the user did not end it. */
  interruption?: string;
}

export interface DictationRecorderAdapter {
  startRecording: (
    config: DictationRecordingConfig | GatewayCompressedRecordingConfig,
  ) => Promise<unknown>;
  stopRecording: () => Promise<DictationRecordingResult | null | undefined>;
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
  /** Whose recording one started now is. */
  clipOwner: VoiceClipOwner;
  /** The text field dictated into, on a screen with several. */
  clipField?: string;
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
}

export interface LocalVoiceDictationSessionDeps {
  getRecorder: () => DictationRecorderAdapter;
  getCurrentSessionScope?: () => string;
  classifyStartRecordingError?: (error: unknown) => StartRecordingErrorCode;
  getRuntimeState: (modelId: string) => Promise<DictationRuntimeSnapshot>;
  resolveSelectedModelId: (currentModelId: string) => Promise<string>;
  getModelState: (modelId: string) => Promise<DictationModelSnapshot>;
  downloadModel: (
    modelId: string,
    onState: (state: DictationModelSnapshot) => void,
  ) => Promise<DictationModelSnapshot>;
  ensurePermission: () => Promise<DictationPermissionResult>;
  /** Writes down whose recording this will be. Rejects when that is not possible. */
  claimRecording: (
    claim: Pick<FinishedDictation, 'mode' | 'modelId' | 'owner' | 'field'> & { id: string },
  ) => Promise<void>;
  dropClaim: (id: string) => Promise<void>;
  /** Takes what the composer on screen holds, to go out with the recording. */
  holdComposer: () => VoiceClipHeldDraft;
  /** Takes over the recording. Resolves once its record is written. */
  keepRecording: (dictation: FinishedDictation) => Promise<unknown>;
  /** Whether a file is a kept recording, which the sweep must leave alone. */
  ownsRecording: (filename: string) => Promise<boolean>;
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
  let activeRecordingOwner: VoiceClipOwner | null = null;
  let activeRecordingField: string | undefined;
  let recordingStartedAt = 0;
  let activeRecordingFilename: string | null = null;
  let inFlightStartAttempt: Promise<void> | null = null;
  let pendingRecorderCleanup: Promise<void> | null = null;
  let finishing: Promise<void> | null = null;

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
      if (baseFilename) await deps.dropClaim(baseFilename);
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
    // Each engine has its own native library, so the runtime state follows the selected model.
    const runtimeState = await deps.getRuntimeState(resolvedModelId);
    if (!disposed) setState({ runtimeState });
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
      if (await deps.ownsRecording(entry)) continue;
      await safeDeleteTempFile(joinDirUri(tempDir, entry));
      removedCount += 1;
    }
    return removedCount;
  }

  /** Drops what is being recorded or prepared. A finished recording is no longer this session's. */
  async function discardActive(): Promise<void> {
    if (finishing) return finishing;
    operationId += 1;
    busy = false;
    const wasRecording = recording;
    const inFlightStart = inFlightStartAttempt;
    const filenameToClean = activeRecordingFilename;
    recording = false;
    activeRecordingModelId = null;
    activeRecordingOwner = null;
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
    const originOwner = context.clipOwner;
    const originField = context.clipField;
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
        // Always verify live model availability on disk before opening the microphone so a model
        // deleted or switched in Settings is never treated as stale-ready.
        const freshModelState = await refreshModelState();
        if (opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope) {
          return;
        }

        const readiness = resolveLocalVoiceReadiness({
          runtimeReady: state.runtimeState?.available ?? null,
          runtimeMessage: state.runtimeState?.message,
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
                  void finishRecording({ autoSend: false, stopped: stoppedRecording });
                }
              },
            })
          : buildDeviceDictationRecordingConfig(filename);

      // Start directly without a separate prepareRecording() call so cancellation never leaves
      // native audio hardware prepared with stale config. Track the start+late-stop promise so a
      // rapid restart after cancel awaits complete teardown first.
      let startFailure: unknown = null;
      let startedAndKept = false;
      const attempt = (async () => {
        const abandoned = () =>
          opId !== operationId || disposed || readLiveSessionScope() !== originSessionScope;
        try {
          await deps.claimRecording({
            id: filename,
            mode: selectedMode,
            modelId: resolvedDeviceModelId,
            owner: originOwner,
            field: originField,
          });
          if (!abandoned()) await deps.getRecorder().startRecording(config);
        } catch (cause) {
          startFailure = cause;
          releaseLiveFilename(filename);
          await deps.dropClaim(filename);
          return;
        }
        if (abandoned()) {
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
        activeRecordingOwner = null;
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
      activeRecordingOwner = originOwner;
      activeRecordingField = originField;
      recordingStartedAt = deps.now();
      safeTriggerHaptic();
      setState({
        phase: 'recording',
        statusMessage: null,
      });
    } catch (cause) {
      releaseLiveFilename(startedFilename);
      activeRecordingModelId = null;
      activeRecordingOwner = null;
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

  /** What the recorder wrote, read from disk when the OS ended the recording before we did. */
  async function findRecordingFile(
    baseFilename: string | null,
  ): Promise<DictationRecordingResult | null> {
    const directory = deps.getTempDirectory();
    if (!baseFilename || !directory) return null;
    const entry = (await deps.listDirectory(directory)).find((name) =>
      DICTATION_TEMP_FILE_EXTENSIONS.some((ext) => name === `${baseFilename}${ext}`),
    );
    return entry ? { fileUri: joinDirUri(directory, entry) } : null;
  }

  async function stopRecorder(baseFilename: string | null): Promise<DictationRecordingResult> {
    let failure: unknown = null;
    try {
      const result = await deps.getRecorder().stopRecording();
      if (result?.fileUri || result?.compression?.compressedFileUri) return result;
    } catch (cause) {
      // The file may still be complete: a call or another app can end a recording before us.
      failure = cause;
    }
    const found = await findRecordingFile(baseFilename);
    if (found) return found;
    throw failure ?? new Error('Recording stopped without producing an audio file.');
  }

  interface FinishOptions {
    autoSend: boolean;
    stopped?: DictationRecordingResult;
    interruption?: string;
  }

  async function runFinish(options: FinishOptions): Promise<void> {
    const opId = ++operationId;
    // Now, not after the recorder stopped: by then another conversation's composer may be open.
    const held = options.autoSend ? deps.holdComposer() : null;
    const baseFilename = activeRecordingFilename;
    const owner = activeRecordingOwner ?? context.clipOwner;
    const field = activeRecordingField;
    const mode = activeRecordingMode;
    const modelId = activeRecordingModelId;
    const elapsedMs = Math.max(0, deps.now() - recordingStartedAt);
    busy = true;
    recording = false;
    activeRecordingModelId = null;
    activeRecordingOwner = null;
    setState({ phase: 'saving', statusMessage: 'Saving recording…' });
    safeTriggerHaptic();
    try {
      let result = options.stopped ?? null;
      let interruption = options.interruption;
      try {
        result ??= await stopRecorder(baseFilename);
      } catch (cause) {
        if (!held) throw cause;
        interruption = `The recording could not be saved: ${getErrorMessage(cause)}`;
      }
      const saved = deps.keepRecording({
        id: baseFilename,
        recording: result,
        durationMs: result?.durationMs || elapsedMs,
        mode,
        modelId,
        autoSend: options.autoSend,
        owner,
        field,
        held,
        ...(interruption ? { interruption } : {}),
      });
      // The clip is shown and owned elsewhere now: the composer need not wait for the disk.
      finishing = null;
      if (opId === operationId) busy = false;
      setState({ phase: 'idle', statusMessage: null, permissionBlocked: false });
      await saved;
    } catch (cause) {
      setState({
        phase: 'error',
        statusMessage: `Could not save the recording: ${getErrorMessage(cause)}`,
      });
    } finally {
      releaseLiveFilename(baseFilename);
      if (opId === operationId) busy = false;
    }
  }

  function finishRecording(options: FinishOptions): Promise<void> {
    if (!recording || busy) return Promise.resolve();
    const run = runFinish(options);
    finishing = run;
    return run.finally(() => {
      if (finishing === run) finishing = null;
    });
  }

  /** The user did not end this recording, so what they said is kept instead of dropped. */
  function interruptActive(reason: string): Promise<void> {
    return recording
      ? finishRecording({ autoSend: false, interruption: `${reason} Your recording is safe.` })
      : discardActive();
  }

  async function stop(autoSend: boolean): Promise<void> {
    await finishRecording({ autoSend });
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
      void interruptActive('Recording stopped when the app left the screen.');
      return;
    }
    // On iOS, the system microphone permission alert briefly moves AppState to 'inactive'
    // while phase === 'preparing' is awaiting ensurePermission(). Keep that flow alive so
    // tapping Allow proceeds into recording, while still canceling active/starting recordings.
    if (nextAppState === 'inactive' && (recording || inFlightStartAttempt !== null)) {
      void interruptActive('Recording stopped when the app left the screen.');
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
        void interruptActive('Recording stopped when you left the conversation.');
      }
      return;
    }

    if ((lostVisibilityOrFocus || modalOpened) && hasActiveDictation) {
      void interruptActive('Recording stopped when the composer closed.');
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
    const ended = interruptActive('Recording stopped when you left the conversation.');
    disposed = true;
    await ended;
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
