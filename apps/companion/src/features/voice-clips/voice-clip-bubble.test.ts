import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';

import { VoiceClipPlayback, type VoiceClipPlayerEvents } from './voice-clip-playback';
import { createTestVoiceClips, flush, TEST_RECORDING } from './voice-clips.fixtures';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
}
const buttons = new Map<string, PrimitiveProps>();
const texts = new Map<string, string>();
const flat = (children: ReactNode): string => React.Children.toArray(children).join('');
const primitive = (tag: string) => (props: PrimitiveProps) => {
  if (props.testID && props.onPress) buttons.set(props.testID, props);
  if (props.testID && tag === 'span') texts.set(props.testID, flat(props.children));
  return React.createElement(tag, null, props.children);
};
mock.module('react-native', {
  namedExports: {
    ActivityIndicator: () => null,
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios },
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });

/** Stands in for the native player and emits what it would. */
class FakePlayer {
  static readonly created: FakePlayer[] = [];
  readonly calls: string[] = [];
  currentTime = 0;
  timeUpdateEventInterval = 0;
  private readonly listeners: Partial<VoiceClipPlayerEvents> = {};
  constructor(readonly uri: string) {
    FakePlayer.created.push(this);
  }
  play() {
    this.calls.push('play');
    this.emit('playingChange', { isPlaying: true });
  }
  pause() {
    this.calls.push('pause');
    this.emit('playingChange', { isPlaying: false });
  }
  release() {
    this.calls.push('release');
  }
  addListener<Name extends keyof VoiceClipPlayerEvents>(
    name: Name,
    listener: VoiceClipPlayerEvents[Name],
  ) {
    Object.assign(this.listeners, { [name]: listener });
  }
  emit(name: keyof VoiceClipPlayerEvents, payload: object) {
    const listener = this.listeners[name] as ((payload: object) => void) | undefined;
    listener?.(payload);
  }
}
const voiceClipPlayer = new VoiceClipPlayback((uri) => new FakePlayer(uri));
mock.module('./voice-clip-player', { namedExports: { voiceClipPlayer } });

let failGateway = true;
const { store } = createTestVoiceClips({
  transcribeOnGateway: async () =>
    failGateway
      ? { status: 'error', transcript: '', message: 'Failed to connect' }
      : { status: 'transcript_ready', transcript: 'from the gateway', message: '' },
});
mock.module('./voice-clips', { namedExports: { voiceClips: store } });

async function withBubble(
  run: (id: string, press: (testID: string) => Promise<void>) => Promise<void>,
) {
  const { VoiceClipBubble } = await import('./components/VoiceClipBubble');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const Host = () => {
    const clips = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    buttons.clear();
    texts.clear();
    return clips.map((clip) =>
      React.createElement(VoiceClipBubble, {
        key: clip.id,
        clip,
        gatewayAllowed: true,
        onDiscard: (clipId: string) => void store.discard(clipId),
      }),
    );
  };
  try {
    await act(async () => root.render(React.createElement(Host)));
    let id = '';
    await act(async () => {
      id = await store.add(TEST_RECORDING);
      await flush();
    });
    await run(id, async (testID) => {
      const button = buttons.get(testID);
      assert.ok(button?.onPress, `${testID} is offered`);
      await act(async () => {
        button.onPress!();
        await flush();
      });
    });
  } finally {
    await act(async () => root.unmount());
    dom.restore();
  }
}

test('Play and Pause replay the saved recording, and its sound ends with the bubble', async () => {
  await withBubble(async (id, press) => {
    assert.equal(texts.get('companion-voice-clip-duration'), '0:07');
    assert.equal(FakePlayer.created.length, 0, 'no player before Play');
    await press('companion-voice-clip-play');
    const player = FakePlayer.created.at(-1)!;
    assert.equal(player.uri, TEST_RECORDING.fileUri);
    assert.equal(buttons.get('companion-voice-clip-play')?.accessibilityLabel, 'Pause recording');
    await act(async () => player.emit('timeUpdate', { currentTime: 3 }));
    assert.equal(texts.get('companion-voice-clip-duration'), '0:03 / 0:07');

    await press('companion-voice-clip-play');
    assert.match(
      buttons.get('companion-voice-clip-play')?.accessibilityLabel ?? '',
      /Play recording/,
    );
    await press('companion-voice-clip-play');
    assert.deepEqual(player.calls, ['play', 'pause', 'play'], 'one player resumes');

    await act(async () => player.emit('playToEnd', {}));
    assert.equal(texts.get('companion-voice-clip-duration'), '0:07');
    assert.equal(player.calls.at(-1), 'release');

    await press('companion-voice-clip-play');
    await press('companion-voice-clip-discard');
    assert.equal(FakePlayer.created.at(-1)!.calls.at(-1), 'release');
    assert.equal(store.get(id), undefined);
  });
});

test('a failed clip offers Retry Gateway, Transcribe Locally and Discard, and each works', async () => {
  const actions = ['retry', 'local', 'discard'].map((name) => `companion-voice-clip-${name}`);
  failGateway = true;
  await withBubble(async (id, press) => {
    assert.equal(texts.get('companion-voice-clip-stage'), 'Failed to connect');
    for (const action of actions) assert.ok(buttons.has(action), action);
    failGateway = false;
    await press('companion-voice-clip-retry');
    assert.equal(store.get(id)?.transcript, 'from the gateway');
    assert.equal(texts.get('companion-voice-clip-stage'), 'Waiting to send…');
    await press('companion-voice-clip-discard');
  });
  failGateway = true;
  await withBubble(async (id, press) => {
    await press('companion-voice-clip-local');
    assert.equal(store.get(id)?.transcript, 'from the device');
    await press('companion-voice-clip-discard');
    assert.deepEqual(store.getSnapshot(), []);
  });
});
