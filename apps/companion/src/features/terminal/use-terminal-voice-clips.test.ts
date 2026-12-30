import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { voiceDraftStorageKey } from '../../lib/voice-draft-storage';
import { createTestVoiceClips, flush, TEST_CLIP_OWNER } from '../voice-clips/voice-clips.fixtures';

import type { TerminalVoiceClips, TerminalVoiceDraft } from './use-terminal-voice-clips';

const PANE = 'macpro:%1';
const RECORDING = 'file:///docs/terminal.wav';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

const connection = {
  activeProfileId: TEST_CLIP_OWNER.gatewayKey,
  gatewayUrl: 'ws://gateway',
  principalId: TEST_CLIP_OWNER.principalId,
};
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: (select: (state: typeof connection) => unknown) => select(connection),
  },
});
const storage = new Map<string, string>();
let storageFails = false;
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async () => null,
    setItem: async (key: string, value: string) => {
      if (storageFails) throw new Error('disk full');
      storage.set(key, value);
    },
  },
});
mock.module('expo-file-system/legacy', {
  namedExports: {
    documentDirectory: 'file:///docs/',
    getInfoAsync: async (uri: string) => ({ exists: uri === RECORDING }),
  },
});
mock.module('../voice-clips/components/VoiceClipCell', { namedExports: {} });
let deviceAnswers: string[] = [];
const { store, removed } = createTestVoiceClips({
  transcribeOnDevice: async () => {
    const transcript = deviceAnswers.shift();
    return transcript
      ? { status: 'transcript_ready', text: transcript, message: '' }
      : { status: 'error', text: '', message: 'Transcription failed: no memory' };
  },
});
mock.module('../voice-clips/voice-clips', { namedExports: { voiceClips: store } });

test('a terminal recording outlives a failed transcription and a closed pane', async () => {
  const { useTerminalVoiceClips } = await import('./use-terminal-voice-clips');
  let voice!: TerminalVoiceClips;
  let stopFails = false;
  let draftBusy = false;
  let shown: TerminalVoiceDraft = { transcript: '', draft: '' };
  const Pane = ({ pane }: { pane: string }) => {
    voice = useTerminalVoiceClips({
      pane,
      recorder: {
        stopRecording: async () => {
          if (stopFails) throw new Error('Not recording');
          return { fileUri: 'file:/docs/terminal.wav', durationMs: 4_000 };
        },
      },
      modelId: 'tinyasr-en-ru-uk',
      hydratedPane: pane,
      draftBusy: [draftBusy],
      current: shown,
      onDraft: (next) => (shown = next),
    });
    return null;
  };
  const dom = installMinimalDom();
  let root = createRoot(dom.container);
  const show = (pane: string) =>
    act(async () => {
      root.render(React.createElement(Pane, { pane }));
      await flush();
    });
  const record = () =>
    act(async () => {
      await voice.openRecording(async () => ({ fileUri: 'file:/docs/terminal.wav' }));
      await voice.finishRecording();
      await flush();
    });
  try {
    await show(PANE);
    await record();
    const [failed] = store.getSnapshot();
    assert.deepEqual([failed?.stage, failed?.fileUri], ['failed', RECORDING]);
    assert.deepEqual(removed, []);

    // Another pane does not show it; this one still does.
    await show('macpro:%2');
    assert.equal(voice.cells.clips.length, 0);
    await show(PANE);
    assert.equal(voice.cells.clips.length, 1);

    // Its text cannot be saved: the recording stays.
    shown = { transcript: 'typed', draft: '' };
    storageFails = true;
    deviceAnswers = ['and spoken'];
    await act(async () => {
      store.transcribeLocally(failed!.id);
      await flush();
    });
    assert.match(store.get(failed!.id)?.error ?? '', /could not be saved: disk full/);
    assert.deepEqual(removed, []);

    assert.equal(shown.transcript, 'typed and spoken');
    storageFails = false;
    await act(async () => {
      store.retry(failed!.id);
      await flush();
    });
    assert.equal(shown.transcript, 'typed and spoken');
    assert.match(storage.get(voiceDraftStorageKey(PANE)) ?? '', /typed and spoken/);
    assert.deepEqual([store.getSnapshot(), removed], [[], [RECORDING]]);

    // A Send is on its way and will clear the draft: the text waits for that.
    draftBusy = true;
    shown = { transcript: 'being sent', draft: '' };
    await show(PANE);
    deviceAnswers = ['said meanwhile'];
    await record();
    assert.equal(shown.transcript, 'being sent');
    draftBusy = false;
    shown = { transcript: '', draft: '' };
    await show(PANE);
    assert.equal(shown.transcript, 'said meanwhile');
    assert.deepEqual(store.getSnapshot(), []);

    // The recorder had already stopped by itself: its file is kept all the same.
    stopFails = true;
    await record();
    assert.equal(store.getSnapshot()[0]?.fileUri, RECORDING);
    store.discard(store.getSnapshot()[0]!.id);
    stopFails = false;

    // Leaving while the microphone is open keeps what was said.
    await act(async () => {
      await voice.openRecording(async () => ({ fileUri: 'file:/docs/terminal.wav' }));
      root.unmount();
      await flush();
    });
    assert.match(store.getSnapshot()[0]?.error ?? '', /when you left the terminal/);
    // The microphone opened only after the pane had closed.
    await act(async () => {
      await voice.openRecording(async () => ({ fileUri: 'file:/docs/terminal.wav' }));
      await flush();
    });
    assert.equal(store.getSnapshot().length, 2);
    root = createRoot(dom.container);
    await show(PANE);
    assert.equal(voice.cells.clips.length, 2);
    // A microphone that does not open leaves nothing behind.
    await act(async () => {
      await assert.rejects(
        voice.openRecording(() => Promise.reject(new Error('busy'))),
        /busy/,
      );
    });
    assert.equal(store.getSnapshot().length, 2);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
});
