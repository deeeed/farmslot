import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, useReducer } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import {
  createTestVoiceClips,
  flush,
  TEST_CLIP_OWNER,
  TEST_RECORDING,
} from '../voice-clips/voice-clips.fixtures';

import {
  initialUniversalAnnotatorState,
  universalAnnotatorOverallNote,
  universalAnnotatorReducer,
  type UniversalAnnotatorState,
} from './universal-annotator-state';
import type { useAnnotatorVoiceClips } from './use-annotator-voice-clips';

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
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: { getItem: async () => null },
});
mock.module('../voice-clips/components/VoiceClipCell', { namedExports: {} });
const { store, removed } = createTestVoiceClips();
mock.module('../voice-clips/voice-clips', { namedExports: { voiceClips: store } });

test('speech joins only the image it was spoken for, and is kept until the notes go out', async () => {
  const {
    ANNOTATOR_CLIP_SCOPE,
    annotatorClipField,
    useAnnotatorVoiceClips: useClips,
  } = await import('./use-annotator-voice-clips');
  let voice!: ReturnType<typeof useAnnotatorVoiceClips>;
  let state!: UniversalAnnotatorState;
  const Annotator = ({ image, visible }: { image: string; visible: boolean }) => {
    const [current, dispatch] = useReducer(
      universalAnnotatorReducer,
      undefined,
      initialUniversalAnnotatorState,
    );
    // As the annotator does when an image opens.
    React.useEffect(() => {
      if (visible) dispatch({ type: 'reset' });
    }, [visible, image]);
    state = current;
    voice = useClips({ visible, targetIdentity: image, state, busy: false, dispatch });
    return null;
  };
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const show = (image: string, visible = true) =>
    act(async () => {
      root.render(React.createElement(Annotator, { image, visible }));
      await flush();
    });
  const note = () => universalAnnotatorOverallNote(state);
  try {
    await show('image-b');
    await act(async () => {
      await store.add({
        ...TEST_RECORDING,
        owner: { ...TEST_CLIP_OWNER, scope: ANNOTATOR_CLIP_SCOPE },
        intent: 'draft',
        field: annotatorClipField('image-a', 'gone'),
      });
      await flush();
    });
    const { id } = store.getSnapshot()[0]!;
    assert.equal(note(), '', 'nothing joins another image by itself');
    assert.equal(voice.cells.clips.length, 1);

    // On its own image it joins; closing without sending gives it back.
    await show('image-a');
    assert.equal(note(), 'from the gateway');
    assert.equal(voice.cells.clips.length, 0);
    await show('image-a', false);
    assert.equal(store.get(id)?.stage, 'ready');
    assert.deepEqual(removed, []);

    // On another image the user may take it. Sending closes the annotator before it answers.
    await show('image-b');
    await act(async () => voice.cells.onUse?.(id));
    assert.equal(note(), 'from the gateway');
    let answer!: () => void;
    await act(async () => voice.deliverSpoken(() => undefined));
    assert.deepEqual(removed, [], 'handing the notes on proves nothing');
    const delivered = voice.deliverSpoken(
      () => new Promise<boolean>((done) => (answer = () => done(true))),
    );
    await show('image-b', false);
    assert.deepEqual(removed, [], 'not answered yet');
    await act(async () => {
      answer();
      await delivered;
      await flush();
    });
    assert.deepEqual([store.getSnapshot(), removed], [[], [TEST_RECORDING.fileUri]]);
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
});
