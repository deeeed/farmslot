import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayCompressedRecordingConfig } from './gateway-voice-dictation';
import {
  buildDictationTempFilename,
  buildDictationWaveformBars,
  canStopAndSendDictation,
  DICTATION_TEMP_FILE_PREFIX,
  formatDictationElapsed,
  formatStartRecordingError,
  isAbandonedDictationAudioFile,
  isMissingFileError,
  isVoiceDictationActive,
  LOCAL_VOICE_DICTATION_BAR_COUNT,
  LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL,
  mergeDictatedTranscript,
  resolveLocalVoiceMicButtonState,
  resolveLocalVoiceReadiness,
  shouldShowVoiceDictationBar,
} from './local-voice-dictation';
import {
  createLocalVoiceDictationSession,
  type DictationModelSnapshot,
  type DictationRecordingConfig,
  type DictationRecordingResult,
  type DictationTranscriptResult,
  type LocalVoiceDictationContext,
  type LocalVoiceDictationSessionDeps,
  type LocalVoiceDictationSessionState,
} from './local-voice-dictation-session';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(overrides?: {
  context?: Partial<LocalVoiceDictationContext>;
  deps?: Partial<LocalVoiceDictationSessionDeps>;
}) {
  const readyModel: DictationModelSnapshot = {
    model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
    status: 'ready',
    source: 'managed',
    progress: 1,
    message: 'Whisper Tiny English is ready for on-device transcription.',
  };

  const startedConfigs: Array<DictationRecordingConfig | GatewayCompressedRecordingConfig> = [];
  let stopCount = 0;
  let permissionCalls = 0;
  const deletedFiles: string[] = [];
  const appliedDrafts: string[] = [];
  const autoSentDrafts: string[] = [];
  const transcribedCalls: Array<{ fileUri?: string; modelId: string }> = [];
  const warnings: unknown[][] = [];
  const states: LocalVoiceDictationSessionState[] = [];

  const context: LocalVoiceDictationContext = {
    sessionScope: 'local:session-1',
    draft: '',
    editable: true,
    composerVisible: true,
    focused: true,
    canSendInput: true,
    hasUploadingAttachments: false,
    attachModalOpen: false,
    onApplyDraft: (next) => {
      appliedDrafts.push(next);
      context.draft = next;
    },
    onAutoSendDraft: async (next) => {
      autoSentDrafts.push(next);
      context.draft = '';
    },
    ...overrides?.context,
  };

  const recorder = {
    startRecording: async (config: DictationRecordingConfig | GatewayCompressedRecordingConfig) => {
      startedConfigs.push(config);
    },
    stopRecording: async (): Promise<DictationRecordingResult> => {
      stopCount += 1;
      const lastFilename = startedConfigs[startedConfigs.length - 1]?.filename ?? 'clip';
      return { fileUri: `file:///docs/${lastFilename}.wav` };
    },
  };

  const deps: LocalVoiceDictationSessionDeps = {
    getRecorder: () => recorder,
    getRuntimeState: async () => ({ available: true, message: 'Ready' }),
    resolveSelectedModelId: async (current) => current,
    getModelState: async () => readyModel,
    downloadModel: async () => readyModel,
    ensurePermission: async () => {
      permissionCalls += 1;
      return { granted: true };
    },
    transcribe: async (rec, modelId): Promise<DictationTranscriptResult> => {
      transcribedCalls.push({ fileUri: rec?.fileUri, modelId });
      return {
        status: 'transcript_ready',
        transcript: 'check the failing tests',
        message: 'Transcribed locally.',
      };
    },
    getTempDirectory: () => 'file:///docs/',
    listDirectory: async () => [],
    deleteFile: async (uri) => {
      deletedFiles.push(uri);
    },
    triggerHaptic: async () => undefined,
    warn: (...args) => {
      warnings.push(args);
    },
    now: () => 1_700_000_000_000,
    initialModelId: 'whisper-tiny-en',
    onStateChange: (next) => {
      states.push(next);
    },
    ...overrides?.deps,
  };

  const session = createLocalVoiceDictationSession(context, deps);
  return {
    session,
    context,
    startedConfigs,
    getStopCount: () => stopCount,
    getPermissionCalls: () => permissionCalls,
    deletedFiles,
    appliedDrafts,
    autoSentDrafts,
    transcribedCalls,
    warnings,
    states,
    readyModel,
  };
}

test('mergeDictatedTranscript inserts into empty draft and preserves draft on empty transcript', () => {
  assert.equal(mergeDictatedTranscript('', 'Check the failing tests'), 'Check the failing tests');
  assert.equal(mergeDictatedTranscript('   \n  ', '  Ship the patch  '), 'Ship the patch');
  assert.equal(mergeDictatedTranscript('Existing prompt', ''), 'Existing prompt');
  assert.equal(mergeDictatedTranscript('Existing prompt', '   \t\n  '), 'Existing prompt');
});

test('mergeDictatedTranscript joins with smart whitespace without doubling spaces or newlines', () => {
  assert.equal(
    mergeDictatedTranscript('Please review PR 42', 'and check lint'),
    'Please review PR 42 and check lint',
  );
  assert.equal(
    mergeDictatedTranscript('Please review PR 42 ', 'and check lint'),
    'Please review PR 42 and check lint',
  );
  assert.equal(mergeDictatedTranscript('First line\n', 'Second line'), 'First line\nSecond line');
  assert.equal(mergeDictatedTranscript('Indented:\n  ', '  run tests  '), 'Indented:\n  run tests');
});

test('formatDictationElapsed handles zero, negative, non-finite, and multi-minute durations', () => {
  assert.equal(formatDictationElapsed(0), '0:00');
  assert.equal(formatDictationElapsed(-500), '0:00');
  assert.equal(formatDictationElapsed(Number.NaN), '0:00');
  assert.equal(formatDictationElapsed(999), '0:00');
  assert.equal(formatDictationElapsed(1000), '0:01');
  assert.equal(formatDictationElapsed(9_400), '0:09');
  assert.equal(formatDictationElapsed(65_000), '1:05');
  assert.equal(formatDictationElapsed(612_000), '10:12');
});

test('dictation temp filename helpers identify only abandoned dictation WAV files and missing-file errors', () => {
  const baseName = buildDictationTempFilename(1700000000000, 3);
  assert.equal(baseName, `${DICTATION_TEMP_FILE_PREFIX}1700000000000-3`);
  assert.equal(isAbandonedDictationAudioFile(`${baseName}.wav`), true);
  assert.equal(isAbandonedDictationAudioFile(`${baseName}.wav`, baseName), false);
  assert.equal(isAbandonedDictationAudioFile('other-recording.wav'), false);
  assert.equal(isAbandonedDictationAudioFile(`${baseName}.txt`), false);

  assert.equal(isMissingFileError({ code: 'ENOENT', message: 'missing' }), true);
  assert.equal(isMissingFileError(new Error('File does not exist')), true);
  assert.equal(isMissingFileError(new Error('EACCES: permission denied')), false);
});

test('buildDictationWaveformBars windows to maxBars and normalizes amplitude, rms, dB, and silence', () => {
  assert.deepEqual(buildDictationWaveformBars(undefined), []);
  assert.deepEqual(buildDictationWaveformBars([]), []);
  assert.deepEqual(buildDictationWaveformBars([{ amplitude: 0.2 }], 0), []);

  const manyPoints = Array.from({ length: 50 }, (_, index) => ({
    amplitude: index / 100,
  }));
  const defaultWindow = buildDictationWaveformBars(manyPoints);
  assert.equal(defaultWindow.length, LOCAL_VOICE_DICTATION_BAR_COUNT);
  assert.ok(defaultWindow.every((bar) => bar >= LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL && bar <= 1));

  const customWindow = buildDictationWaveformBars(
    [
      { amplitude: 0.5, silent: true },
      { amplitude: 0 },
      { amplitude: 0.35 },
      { rms: 0.175 },
      { dB: -27.5 },
      { dB: -80 },
    ],
    6,
  );
  assert.equal(customWindow.length, 6);
  assert.equal(customWindow[0], LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL);
  assert.equal(customWindow[1], LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL);
  assert.equal(customWindow[2], 1);
  assert.ok(customWindow[3]! > 0.6 && customWindow[3]! < 0.8);
  assert.ok(customWindow[4]! > 0.6 && customWindow[4]! < 0.8);
  assert.equal(customWindow[5], LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL);
});

test('resolveLocalVoiceReadiness classifies runtime unavailable, pending, setup needed, and ready', () => {
  const unavailable = resolveLocalVoiceReadiness({
    runtimeReady: false,
    runtimeMessage: 'Sherpa native runtime is unavailable.',
    modelStatus: 'not_downloaded',
  });
  assert.equal(unavailable.ready, false);
  assert.equal(unavailable.runtimeUnavailable, true);
  assert.equal(unavailable.needsModelSetup, false);
  assert.match(unavailable.message ?? '', /unavailable/i);

  const pending = resolveLocalVoiceReadiness({
    runtimeReady: null,
    modelStatus: null,
  });
  assert.equal(pending.ready, false);
  assert.equal(pending.pending, true);
  assert.match(pending.message ?? '', /Checking/i);

  const notDownloaded = resolveLocalVoiceReadiness({
    runtimeReady: true,
    modelStatus: 'not_downloaded',
    modelName: 'Whisper Tiny English',
  });
  assert.equal(notDownloaded.ready, false);
  assert.equal(notDownloaded.needsModelSetup, true);
  assert.match(notDownloaded.message ?? '', /Whisper Tiny English.*Download/i);

  const incomplete = resolveLocalVoiceReadiness({
    runtimeReady: true,
    modelStatus: 'incomplete',
    modelName: 'Whisper Tiny English',
  });
  assert.equal(incomplete.ready, false);
  assert.equal(incomplete.needsModelSetup, true);
  assert.match(incomplete.message ?? '', /incomplete/i);

  const ready = resolveLocalVoiceReadiness({
    runtimeReady: true,
    modelStatus: 'ready',
    modelName: 'Whisper Tiny English',
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.needsModelSetup, false);
  assert.equal(ready.runtimeUnavailable, false);
  assert.equal(ready.message, null);
});

test('resolveLocalVoiceMicButtonState handles recording, busy, downloading, disabled, setup, and idle states', () => {
  const recording = resolveLocalVoiceMicButtonState({
    phase: 'recording',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(recording.disabled, false);
  assert.equal(recording.active, true);
  assert.equal(recording.busy, false);
  assert.match(recording.accessibilityLabel, /Stop voice dictation/i);

  const downloading = resolveLocalVoiceMicButtonState({
    phase: 'downloading',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: true,
    runtimeUnavailable: false,
  });
  assert.equal(downloading.disabled, true);
  assert.equal(downloading.busy, true);
  assert.match(downloading.accessibilityLabel, /Downloading voice model/i);

  const preparing = resolveLocalVoiceMicButtonState({
    phase: 'preparing',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(preparing.disabled, true);
  assert.equal(preparing.busy, true);
  assert.match(preparing.accessibilityLabel, /Preparing/i);

  const transcribing = resolveLocalVoiceMicButtonState({
    phase: 'transcribing',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(transcribing.disabled, true);
  assert.equal(transcribing.busy, true);
  assert.match(transcribing.accessibilityLabel, /Transcribing/i);

  const lockedByModal = resolveLocalVoiceMicButtonState({
    phase: 'idle',
    editable: true,
    attachModalOpen: true,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(lockedByModal.disabled, true);
  assert.match(lockedByModal.accessibilityHint ?? '', /attachment picker/i);

  const readOnly = resolveLocalVoiceMicButtonState({
    phase: 'idle',
    editable: false,
    attachModalOpen: false,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(readOnly.disabled, true);

  const needsSetup = resolveLocalVoiceMicButtonState({
    phase: 'idle',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: true,
    runtimeUnavailable: false,
  });
  assert.equal(needsSetup.disabled, false);
  assert.equal(needsSetup.needsSetup, true);
  assert.match(needsSetup.accessibilityLabel, /setup required/i);

  const readyIdle = resolveLocalVoiceMicButtonState({
    phase: 'idle',
    editable: true,
    attachModalOpen: false,
    needsModelSetup: false,
    runtimeUnavailable: false,
  });
  assert.equal(readyIdle.disabled, false);
  assert.equal(readyIdle.active, false);
  assert.equal(readyIdle.needsSetup, false);
  assert.match(readyIdle.accessibilityLabel, /Dictate message locally/i);
});

test('canStopAndSendDictation, shouldShowVoiceDictationBar, and isVoiceDictationActive guard transitions', () => {
  assert.equal(
    canStopAndSendDictation({
      phase: 'recording',
      canSendInput: true,
      hasUploadingAttachments: false,
    }),
    true,
  );
  assert.equal(
    canStopAndSendDictation({
      phase: 'recording',
      canSendInput: true,
      hasUploadingAttachments: true,
    }),
    false,
  );
  assert.equal(
    canStopAndSendDictation({
      phase: 'recording',
      canSendInput: false,
      hasUploadingAttachments: false,
    }),
    false,
  );
  assert.equal(
    canStopAndSendDictation({
      phase: 'transcribing',
      canSendInput: true,
      hasUploadingAttachments: false,
    }),
    false,
  );

  assert.equal(shouldShowVoiceDictationBar('idle', null), false);
  assert.equal(shouldShowVoiceDictationBar('idle', '   '), false);
  assert.equal(shouldShowVoiceDictationBar('idle', 'Notice'), true);
  assert.equal(shouldShowVoiceDictationBar('recording', null), true);
  assert.equal(shouldShowVoiceDictationBar('downloading', null), true);
  assert.equal(shouldShowVoiceDictationBar('model_unavailable', null), true);

  assert.equal(isVoiceDictationActive('idle'), false);
  assert.equal(isVoiceDictationActive('error'), false);
  assert.equal(isVoiceDictationActive('downloading'), false);
  assert.equal(isVoiceDictationActive('model_unavailable'), false);
  assert.equal(isVoiceDictationActive('preparing'), true);
  assert.equal(isVoiceDictationActive('recording'), true);
  assert.equal(isVoiceDictationActive('transcribing'), true);
});

test('Stop & Send merges draft and transcript, dispatches once, clears draft, and deletes temp WAV', async () => {
  const h = createHarness({
    context: { draft: 'Review PR 42' },
    deps: {
      transcribe: async () => ({
        status: 'transcript_ready',
        transcript: 'and run tests',
        message: 'Transcribed locally.',
      }),
    },
  });

  await h.session.initialize();
  await h.session.start();
  assert.equal(h.session.getState().phase, 'recording');
  assert.equal(h.startedConfigs.length, 1);
  assert.match(h.startedConfigs[0]!.filename, /^farmslot-voice-dictation-/);

  await h.session.stop(true);
  assert.deepEqual(h.autoSentDrafts, ['Review PR 42 and run tests']);
  assert.deepEqual(h.appliedDrafts, []);
  assert.equal(h.context.draft, '');
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.deletedFiles.length, 1);
  assert.match(h.deletedFiles[0]!, /farmslot-voice-dictation-.*\.wav$/);
});

test('Stop & Send falls back cleanly on empty or failed transcript while preserving existing draft and deleting temp WAV', async () => {
  const h = createHarness({
    context: { draft: 'Keep this draft' },
    deps: {
      transcribe: async () => ({
        status: 'error',
        transcript: '',
        message: 'No speech detected.',
      }),
    },
  });

  await h.session.initialize();
  await h.session.start();
  await h.session.stop(true);

  assert.deepEqual(h.autoSentDrafts, []);
  assert.deepEqual(h.appliedDrafts, []);
  assert.equal(h.context.draft, 'Keep this draft');
  assert.equal(h.session.getState().phase, 'error');
  assert.equal(h.session.getState().statusMessage, 'No speech detected.');
  assert.equal(h.deletedFiles.length, 1);
});

test('losing focus or replacing composer with Resume footer immediately stops recording and cleans temp WAV', async () => {
  const h = createHarness();
  await h.session.initialize();

  // Case 1: tab/screen blur while recording.
  await h.session.start();
  assert.equal(h.session.getState().phase, 'recording');
  h.session.updateContext({ ...h.context, focused: false });
  await Promise.resolve();
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.getStopCount(), 1);
  assert.equal(h.deletedFiles.length, 1);

  // Case 2: Resume footer replaces composer while recording.
  h.session.updateContext({ ...h.context, focused: true, composerVisible: true });
  await h.session.start();
  assert.equal(h.session.getState().phase, 'recording');
  h.session.updateContext({ ...h.context, focused: true, composerVisible: false });
  await Promise.resolve();
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.getStopCount(), 2);
  assert.equal(h.deletedFiles.length, 2);
});

test('cancelling or blurring while startRecording is in flight immediately stops and deletes the newly started recording', async () => {
  const startGate = createDeferred<void>();
  let stopCalls = 0;
  const h = createHarness({
    deps: {
      getRecorder: () => ({
        startRecording: () => startGate.promise,
        stopRecording: async () => {
          stopCalls += 1;
          return { fileUri: 'file:///docs/farmslot-voice-dictation-inflight.wav' };
        },
      }),
    },
  });

  await h.session.initialize();
  const startPromise = h.session.start();
  // Wait for async readiness/permission checks to reach startRecording.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.session.getState().phase, 'preparing');

  // Blur fires while native startRecording() is still pending.
  h.session.updateContext({ ...h.context, focused: false });
  assert.equal(h.session.getState().phase, 'idle');

  // Native startRecording resolves late -> must immediately stop & delete temp WAV.
  startGate.resolve();
  await startPromise;
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(stopCalls, 1);
  assert.deepEqual(h.deletedFiles, ['file:///docs/farmslot-voice-dictation-inflight.wav']);
});

test('start always checks fresh model availability before opening mic and pins the verified model ID for transcription', async () => {
  let modelOnDisk: DictationModelSnapshot = {
    model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
    status: 'ready',
    source: 'managed',
    progress: 1,
    message: 'Ready',
  };
  let selectedModelId = 'whisper-tiny-en';

  const h = createHarness({
    deps: {
      resolveSelectedModelId: async () => selectedModelId,
      getModelState: async () => modelOnDisk,
    },
  });

  await h.session.initialize();
  assert.equal(h.session.getState().modelState?.status, 'ready');

  // Model gets deleted in Settings before the user taps Mic.
  modelOnDisk = {
    model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
    status: 'not_downloaded',
    source: 'managed',
    progress: null,
    message: 'Whisper Tiny English is not downloaded.',
  };

  await h.session.start();
  assert.equal(h.session.getState().phase, 'model_unavailable');
  assert.equal(h.getPermissionCalls(), 0);
  assert.equal(h.startedConfigs.length, 0);

  // Now user switches to qwen3 and it is ready -> model ID must stay pinned during recording.
  selectedModelId = 'qwen3-asr-0.6B-int8-2026-03-25';
  modelOnDisk = {
    model: { id: 'qwen3-asr-0.6B-int8-2026-03-25', name: 'Qwen3-ASR 0.6B INT8' },
    status: 'ready',
    source: 'managed',
    progress: 1,
    message: 'Ready',
  };

  await h.session.start();
  assert.equal(h.session.getState().phase, 'recording');

  // Preference changes while recording is active -> stop must still transcribe with pinned ID.
  selectedModelId = 'whisper-tiny-en';
  await h.session.stop(false);
  assert.equal(h.transcribedCalls.length, 1);
  assert.equal(h.transcribedCalls[0]!.modelId, 'qwen3-asr-0.6B-int8-2026-03-25');
});

test('inline model download streams progress, transitions to idle when ready, and surfaces errors for retry', async () => {
  let shouldFail = false;
  const h = createHarness({
    deps: {
      getModelState: async () => ({
        model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
        status: 'not_downloaded',
        source: 'managed',
        progress: null,
        message: 'Not downloaded',
      }),
      downloadModel: async (_modelId, onState) => {
        onState({
          model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
          status: 'downloading',
          source: 'managed',
          progress: 0.5,
          message: 'Downloading Whisper Tiny English: 50%',
        });
        if (shouldFail) throw new Error('Network offline');
        return {
          model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
          status: 'ready',
          source: 'managed',
          progress: 1,
          message: 'Ready',
        };
      },
    },
  });

  await h.session.initialize();
  shouldFail = true;
  await h.session.downloadModel();
  assert.equal(h.session.getState().phase, 'model_unavailable');
  assert.match(h.session.getState().statusMessage ?? '', /Network offline/);
  assert.equal(h.session.getState().downloadProgress, null);

  shouldFail = false;
  await h.session.downloadModel();
  assert.ok(h.states.some((s) => s.phase === 'downloading' && s.downloadProgress === 0.5));
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.session.getState().modelState?.status, 'ready');
  assert.equal(h.session.getState().downloadProgress, null);
});

test('sweepAbandonedTempFiles removes only abandoned dictation WAVs, ignores ENOENT, and warns on real delete failures', async () => {
  const h = createHarness({
    deps: {
      listDirectory: async () => [
        'farmslot-voice-dictation-1000-1.wav',
        'farmslot-voice-dictation-2000-2.wav',
        'farmslot-voice-dictation-3000-3.wav',
        'user-note.wav',
        'other.json',
      ],
      deleteFile: async (uri) => {
        if (uri.endsWith('2000-2.wav')) {
          const err = new Error('ENOENT: no such file');
          throw err;
        }
        if (uri.endsWith('3000-3.wav')) {
          throw new Error('EACCES: read-only filesystem');
        }
        h.deletedFiles.push(uri);
      },
    },
  });

  const swept = await h.session.sweepAbandonedTempFiles();
  assert.equal(swept, 3);
  assert.deepEqual(h.deletedFiles, ['file:///docs/farmslot-voice-dictation-1000-1.wav']);
  assert.equal(h.warnings.length, 1);
  assert.match(String(h.warnings[0]![0]), /Failed to delete temp audio file/);
});

test('async transcription resolving after synchronous session switch never leaks into the new conversation', async () => {
  let liveSessionScope = 'local:session-1';
  const transcribeGate = createDeferred<DictationTranscriptResult>();

  const h = createHarness({
    context: { sessionScope: 'local:session-1', draft: 'Draft A' },
    deps: {
      getCurrentSessionScope: () => liveSessionScope,
      transcribe: () => transcribeGate.promise,
    },
  });

  await h.session.initialize();
  await h.session.start();
  const stopPromise = h.session.stop(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.session.getState().phase, 'transcribing');

  // Conversation switches synchronously during render BEFORE updateContext() effect runs.
  liveSessionScope = 'local:session-2';
  transcribeGate.resolve({
    status: 'transcript_ready',
    transcript: 'spoken for session 1',
    message: 'Transcribed locally.',
  });
  await stopPromise;

  assert.deepEqual(h.appliedDrafts, []);
  assert.deepEqual(h.autoSentDrafts, []);
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.deletedFiles.length, 1);
});

test('rapid cancel and restart awaits pending recorder teardown before opening the microphone again', async () => {
  const startGate1 = createDeferred<void>();
  const stopGate1 = createDeferred<DictationRecordingResult>();
  const events: string[] = [];
  let startCall = 0;

  const h = createHarness({
    deps: {
      getRecorder: () => ({
        startRecording: async (config) => {
          startCall += 1;
          const call = startCall;
          events.push(`start:${call}:begin:${config.filename}`);
          if (call === 1) {
            await startGate1.promise;
          }
          events.push(`start:${call}:end`);
        },
        stopRecording: async () => {
          events.push('stop:begin');
          const res = await stopGate1.promise;
          events.push('stop:end');
          return res;
        },
      }),
      deleteFile: async (uri) => {
        events.push(`delete:${uri}`);
      },
    },
  });

  await h.session.initialize();
  const firstStart = h.session.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(startCall, 1);

  // Cancel while first startRecording is in flight, then immediately restart.
  const cancelPromise = h.session.cancel();
  const secondStart = h.session.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Second start must NOT invoke startRecording yet while first start+stop teardown is pending.
  assert.equal(startCall, 1);

  startGate1.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(startCall, 1);
  assert.ok(events.includes('stop:begin'));

  stopGate1.resolve({ fileUri: 'file:///docs/first-canceled.wav' });
  await Promise.all([firstStart, cancelPromise, secondStart]);

  assert.equal(startCall, 2);
  assert.equal(h.session.getState().phase, 'recording');
  const stopEndIndex = events.indexOf('stop:end');
  const deleteIndex = events.indexOf('delete:file:///docs/first-canceled.wav');
  const secondStartIndex = events.findIndex((e) => e.startsWith('start:2:begin:'));
  assert.ok(stopEndIndex >= 0 && deleteIndex > stopEndIndex && secondStartIndex > deleteIndex);

  // Clean up live filename from second recording.
  stopGate1.resolve({ fileUri: 'file:///docs/second.wav' });
  await h.session.dispose();
});

test('mounting a second composer never sweeps a WAV owned by another actively recording composer', async () => {
  const composerA = createHarness({
    deps: { now: () => 1_700_000_111_000 },
  });
  await composerA.session.initialize();
  await composerA.session.start();
  const activeWav = `${composerA.startedConfigs[0]!.filename}.wav`;

  const composerB = createHarness({
    deps: {
      listDirectory: async () => [activeWav, 'farmslot-voice-dictation-1000-99.wav'],
    },
  });
  const swept = await composerB.session.sweepAbandonedTempFiles();
  assert.equal(swept, 1);
  assert.deepEqual(composerB.deletedFiles, ['file:///docs/farmslot-voice-dictation-1000-99.wav']);

  await composerA.session.dispose();
});

test('formatStartRecordingError maps audio-studio v4 StartRecordingErrorCode values to clear user messages', () => {
  assert.match(formatStartRecordingError('ONGOING_CALL'), /active phone call/i);
  assert.match(formatStartRecordingError('ALREADY_RECORDING'), /already in progress/i);
  assert.match(formatStartRecordingError('RECORDING_STOPPING'), /still finishing/i);
  assert.match(formatStartRecordingError('FILE_CREATION_FAILED'), /temporary dictation audio/i);
  assert.match(formatStartRecordingError('PERMISSION_DENIED'), /Microphone permission/i);
  assert.match(formatStartRecordingError('AUDIO_FOCUS_ERROR'), /holding the microphone/i);
  assert.equal(
    formatStartRecordingError('START_FAILED', 'hardware busy'),
    'Could not start dictation: hardware busy',
  );
  assert.equal(formatStartRecordingError('START_FAILED', ''), 'Could not start dictation.');
});

test('dictation configures Android voiceRecognition audioSource, maps v4 start errors, and handles AppState transitions cleanly', async () => {
  const h = createHarness();
  await h.session.initialize();
  await h.session.start();
  assert.deepEqual(h.startedConfigs[0]!.android, { audioSource: 'voiceRecognition' });

  // AppState 'inactive' while actively recording (e.g. Control Center / lock screen) cancels immediately.
  h.session.handleAppStateChange('inactive');
  await Promise.resolve();
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.getStopCount(), 1);
  assert.equal(h.deletedFiles.length, 1);

  // AppState 'background' also cancels active recording and blocks new starts.
  h.session.handleAppStateChange('active');
  await h.session.start();
  assert.equal(h.session.getState().phase, 'recording');
  h.session.handleAppStateChange('background');
  await Promise.resolve();
  assert.equal(h.session.getState().phase, 'idle');
  assert.equal(h.getStopCount(), 2);

  await h.session.start();
  assert.equal(h.startedConfigs.length, 2);

  // iOS microphone permission alert sets AppState='inactive' while phase==='preparing':
  // must NOT cancel so tapping Allow proceeds straight into recording.
  const permGate = createDeferred<{ granted: boolean }>();
  const firstUse = createHarness({
    deps: {
      ensurePermission: () => permGate.promise,
    },
  });
  await firstUse.session.initialize();
  const startPromise = firstUse.session.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(firstUse.session.getState().phase, 'preparing');

  firstUse.session.handleAppStateChange('inactive');
  assert.equal(firstUse.session.getState().phase, 'preparing');

  firstUse.session.handleAppStateChange('active');
  permGate.resolve({ granted: true });
  await startPromise;
  assert.equal(firstUse.session.getState().phase, 'recording');
  assert.equal(firstUse.startedConfigs.length, 1);
  await firstUse.session.dispose();

  // Typed v4 ONGOING_CALL rejection surfaces clear message without crashing.
  const callBlocked = createHarness({
    deps: {
      classifyStartRecordingError: () => 'ONGOING_CALL',
      getRecorder: () => ({
        startRecording: async () => {
          throw Object.assign(new Error('Phone call active'), { code: 'ONGOING_CALL' });
        },
        stopRecording: async () => null,
      }),
    },
  });
  await callBlocked.session.initialize();
  await callBlocked.session.start();
  assert.equal(callBlocked.session.getState().phase, 'error');
  assert.match(callBlocked.session.getState().statusMessage ?? '', /active phone call/i);

  // Typed v4 PERMISSION_DENIED rejection transitions to permission_denied phase.
  const permDenied = createHarness({
    deps: {
      classifyStartRecordingError: () => 'PERMISSION_DENIED',
      getRecorder: () => ({
        startRecording: async () => {
          throw Object.assign(new Error('Denied'), { code: 'PERMISSION_DENIED' });
        },
        stopRecording: async () => null,
      }),
    },
  });
  await permDenied.session.initialize();
  await permDenied.session.start();
  assert.equal(permDenied.session.getState().phase, 'permission_denied');
  assert.match(permDenied.session.getState().statusMessage ?? '', /Microphone permission/i);
});

test('gateway compressed mode records AAC without Sherpa model, transcribes via gateway, and cleans up temp file', async () => {
  let gatewayTranscribedUri = '';
  let localTranscribeCalled = false;
  const gatewayHarness = createHarness({
    context: {
      voiceEngineMode: 'gateway',
      gatewayMaxDurationSec: 60,
    },
    deps: {
      getRuntimeState: async () => ({
        available: false,
        message: 'Sherpa native runtime missing on this device.',
      }),
      getModelState: async () => ({
        model: { id: 'whisper-tiny-en', name: 'Whisper Tiny English' },
        status: 'not_downloaded',
        source: 'managed',
        progress: null,
        message: 'Not downloaded',
      }),
      getRecorder: () => ({
        startRecording: async (config) => {
          gatewayHarness.startedConfigs.push(config);
        },
        stopRecording: async () => {
          const filename = gatewayHarness.startedConfigs.at(-1)?.filename ?? 'clip';
          return {
            compression: {
              compressedFileUri: `file:///docs/${filename}.m4a`,
              mimeType: 'audio/mp4',
              size: 16_384,
            },
          };
        },
      }),
      transcribe: async () => {
        localTranscribeCalled = true;
        return { status: 'error', transcript: '', message: 'should not call local transcribe' };
      },
      transcribeGateway: async (rec) => {
        gatewayTranscribedUri = rec?.compression?.compressedFileUri ?? '';
        return {
          status: 'transcript_ready',
          transcript: 'run the integration suite',
          message: 'Transcribed via gateway.',
        };
      },
    },
  });

  await gatewayHarness.session.initialize();
  await gatewayHarness.session.start();
  assert.equal(gatewayHarness.session.getState().phase, 'recording');
  assert.equal(gatewayHarness.startedConfigs.length, 1);
  const cfg = gatewayHarness.startedConfigs[0] as GatewayCompressedRecordingConfig;
  assert.equal(cfg.output.primary.enabled, false);
  assert.equal(cfg.output.compressed.enabled, true);
  assert.equal(cfg.output.compressed.format, 'aac');
  assert.equal(cfg.maxDurationMs, 60_000);

  await gatewayHarness.session.stop(false);
  assert.equal(gatewayHarness.session.getState().phase, 'idle');
  assert.equal(localTranscribeCalled, false);
  assert.match(gatewayTranscribedUri, /\.m4a$/);
  assert.deepEqual(gatewayHarness.appliedDrafts, ['run the integration suite']);
  assert.deepEqual(gatewayHarness.deletedFiles, [gatewayTranscribedUri]);

  // Unavailable gateway reason fails cleanly before opening microphone
  const unavailableHarness = createHarness({
    context: {
      voiceEngineMode: 'gateway',
      gatewayUnavailableReason: 'Gateway voice dictation is disabled on this server.',
    },
  });
  await unavailableHarness.session.start();
  assert.equal(unavailableHarness.session.getState().phase, 'error');
  assert.equal(unavailableHarness.startedConfigs.length, 0);
  assert.match(unavailableHarness.session.getState().statusMessage ?? '', /disabled/i);

  // Compressed temp files are recognized for abandoned-file sweep
  assert.equal(isAbandonedDictationAudioFile(`${DICTATION_TEMP_FILE_PREFIX}100-1.m4a`, null), true);
  assert.equal(isAbandonedDictationAudioFile(`${DICTATION_TEMP_FILE_PREFIX}100-1.aac`, null), true);
  assert.equal(
    isAbandonedDictationAudioFile(
      `${DICTATION_TEMP_FILE_PREFIX}100-1.m4a`,
      `${DICTATION_TEMP_FILE_PREFIX}100-1`,
    ),
    false,
  );
});

test('cancelling while transcribing aborts the transcription and deletes the recording', async () => {
  const finished = createDeferred<DictationTranscriptResult>();
  let signal: AbortSignal | undefined;
  const h = createHarness({
    deps: {
      transcribe: async (_recording, _modelId, abortSignal) => {
        signal = abortSignal;
        return finished.promise;
      },
    },
  });
  await h.session.initialize();
  await h.session.start();
  const stopped = h.session.stop(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.session.getState().phase, 'transcribing');
  assert.equal(signal?.aborted, false);

  await h.session.cancel();
  assert.equal(signal?.aborted, true);
  assert.equal(h.session.getState().phase, 'idle');
  finished.resolve({ status: 'error', transcript: '', message: 'cancelled' });
  await stopped;
  assert.equal(h.session.getState().phase, 'idle');
  assert.deepEqual(h.appliedDrafts, []);
  assert.equal(h.deletedFiles.length, 1);
});

test('dictation checks the runtime of the model selected now, not the one selected at mount', async () => {
  let selected = 'whisper-tiny-en';
  const h = createHarness({
    deps: {
      resolveSelectedModelId: async () => selected,
      getRuntimeState: async (modelId) => ({
        available: modelId === 'whisper-tiny-en',
        message: `${modelId} runtime`,
      }),
    },
  });
  await h.session.initialize();
  selected = 'tinyasr-en-ru-uk';
  await h.session.start();
  assert.equal(h.session.getState().phase, 'error');
  assert.equal(h.session.getState().statusMessage, 'tinyasr-en-ru-uk runtime');
  assert.equal(h.startedConfigs.length, 0);
});
