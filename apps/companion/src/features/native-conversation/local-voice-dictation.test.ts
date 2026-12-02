import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDictationWaveformBars,
  canStopAndSendDictation,
  formatDictationElapsed,
  isVoiceDictationActive,
  LOCAL_VOICE_DICTATION_BAR_COUNT,
  LOCAL_VOICE_DICTATION_MIN_BAR_LEVEL,
  mergeDictatedTranscript,
  resolveLocalVoiceMicButtonState,
  resolveLocalVoiceReadiness,
  shouldShowVoiceDictationBar,
} from './local-voice-dictation';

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
  assert.match(notDownloaded.message ?? '', /Whisper Tiny English.*Settings/i);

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

test('resolveLocalVoiceMicButtonState handles recording, busy, disabled, setup, and idle states', () => {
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
  assert.equal(shouldShowVoiceDictationBar('model_unavailable', null), true);

  assert.equal(isVoiceDictationActive('idle'), false);
  assert.equal(isVoiceDictationActive('error'), false);
  assert.equal(isVoiceDictationActive('model_unavailable'), false);
  assert.equal(isVoiceDictationActive('preparing'), true);
  assert.equal(isVoiceDictationActive('recording'), true);
  assert.equal(isVoiceDictationActive('transcribing'), true);
});
