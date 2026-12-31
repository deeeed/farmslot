import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../../components/minimal-dom.fixtures';
import {
  buildDictationWaveformBars,
  LOCAL_VOICE_DICTATION_BAR_COUNT,
  type LocalVoiceDictationWaveformPoint,
} from '../local-voice-dictation';

import type { NativeVoiceDictationBarProps } from './NativeVoiceDictationBar';

const STRIP_WIDTH = 240;

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  [prop: string]: unknown;
}
/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const { testID, onLayout } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, rest);
    return () => void shown.delete(testID);
  });
  useLayoutEffect(() => {
    onLayout?.({ nativeEvent: { layout: { width: STRIP_WIDTH } } });
  }, []);
  return React.createElement('div', {}, children);
}
/** Props of the Skia paths on screen, in drawing order. */
let paths: { path: string; color: string; style?: string }[] = [];
const Path = (props: (typeof paths)[number]) => {
  useLayoutEffect(() => {
    paths.push(props);
    return () => void paths.splice(paths.indexOf(props), 1);
  });
  return null;
};
const nothing = () => null;

mock.module('@expo/vector-icons', {
  namedExports: { Ionicons: nothing, MaterialIcons: nothing, MaterialCommunityIcons: nothing },
});
mock.module('react-native', {
  namedExports: {
    ActivityIndicator: nothing,
    Linking: { openSettings: async () => undefined },
    Platform: { OS: 'ios' },
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    TouchableOpacity: Primitive,
    View: Primitive,
  },
});
// The real @siteed/audio-ui draws onto these, so the assertions read the shapes it computes.
mock.module('@shopify/react-native-skia', {
  namedExports: {
    AlphaType: {},
    Canvas: Primitive,
    ColorType: {},
    Group: Primitive,
    Image: nothing,
    Line: nothing,
    Path,
    Rect: nothing,
    RoundedRect: nothing,
    Skia: {},
    Text: nothing,
  },
});
mock.module('react-native-gesture-handler', {
  namedExports: { Gesture: {}, GestureDetector: Primitive },
});
mock.module('react-native-reanimated', {
  defaultExport: { View: Primitive, createAnimatedComponent: (component: unknown) => component },
  namedExports: Object.fromEntries(
    [
      'cancelAnimation',
      'runOnJS',
      'useAnimatedStyle',
      'useDerivedValue',
      'useFrameCallback',
      'useSharedValue',
      'withRepeat',
      'withSequence',
      'withSpring',
      'withTiming',
    ].map((name) => [name, nothing]),
  ),
});
mock.module('../../../components/ui/ScalePressable', {
  namedExports: { ScalePressable: Primitive },
});

const dom = installMinimalDom();
test.after(dom.restore);
let NativeVoiceDictationBar: typeof import('./NativeVoiceDictationBar').NativeVoiceDictationBar;
let colors: typeof import('../../../lib/theme').colors;
test.before(async () => {
  ({ NativeVoiceDictationBar } = await import('./NativeVoiceDictationBar'));
  ({ colors } = await import('../../../lib/theme'));
});

const id = (name: string) => `companion-native-voice-${name}`;
const segments = (rms: number, silent = false): LocalVoiceDictationWaveformPoint[] =>
  Array.from({ length: LOCAL_VOICE_DICTATION_BAR_COUNT }, () => ({
    // Speech peaks sit about three times above its RMS.
    amplitude: rms * 3,
    rms,
    silent,
  }));

async function withBar(
  overrides: Partial<NativeVoiceDictationBarProps>,
  check: () => void,
): Promise<void> {
  const root = createRoot(dom.container);
  await act(async () =>
    root.render(
      React.createElement(NativeVoiceDictationBar, {
        phase: 'recording',
        statusMessage: null,
        permissionBlocked: false,
        downloadProgress: null,
        canDownloadInline: true,
        elapsedMs: 0,
        waveformBars: buildDictationWaveformBars(undefined),
        canStopAndSend: true,
        onStopToDraft: () => {},
        onStopAndSend: () => {},
        onCancel: () => {},
        onDownloadModel: () => {},
        onDismiss: () => {},
        ...overrides,
      }),
    ),
  );
  try {
    check();
  } finally {
    await act(async () => root.unmount());
  }
}

/** Height and color of the wave drawn for these analysis points. */
async function drawn(points: LocalVoiceDictationWaveformPoint[] | undefined) {
  let result = { height: 0, color: '' };
  await withBar({ waveformBars: buildDictationWaveformBars(points) }, () => {
    const outline = paths.find(({ style }) => style === 'stroke');
    assert.ok(outline, 'the wave outline is drawn');
    const ys = [...outline.path.matchAll(/-?[\d.]+ (-?[\d.]+)/g)].map((match) => Number(match[1]));
    result = { height: Math.max(...ys) - Math.min(...ys), color: outline.color };
  });
  return result;
}

test('recording draws a 34 px mirrored wave across the strip, hidden from screen readers', async () => {
  await withBar({ waveformBars: buildDictationWaveformBars(segments(0.05)) }, () => {
    const strip = shown.get(id('waveform'));
    assert.equal(strip?.accessibilityElementsHidden, true);
    assert.equal(strip?.importantForAccessibility, 'no-hide-descendants');
    const canvas = shown.get(id('waveform-preview-canvas'));
    assert.deepEqual(canvas?.style, { width: STRIP_WIDTH, height: 34 });
    // mirror-wave is the only variant with a filled envelope behind its outline.
    assert.deepEqual(
      paths.map(({ style }) => style),
      [undefined, 'stroke'],
    );
  });
});

test('silence, quiet, normal and loud speech draw visibly different heights', async () => {
  const silence = await drawn(segments(0.004, true));
  const quiet = await drawn(segments(0.015));
  const normal = await drawn(segments(0.05));
  const loud = await drawn(segments(0.1));
  assert.ok(silence.height < 2, `silence is a flat baseline: ${silence.height}`);
  assert.ok(quiet.height > silence.height + 8, `quiet: ${quiet.height}`);
  assert.ok(normal.height > quiet.height + 6, `normal: ${normal.height}`);
  assert.ok(loud.height > normal.height + 6, `loud: ${loud.height}`);
  assert.ok(loud.height <= 34, `loud stays inside the strip: ${loud.height}`);
  assert.equal(silence.color, colors.textMuted);
  assert.equal(normal.color, colors.accent);
  assert.deepEqual(await drawn(undefined), silence, 'no points yet looks like silence');
});

test('cancel, transcribe, and stop and send call their own handler', async () => {
  const calls: string[] = [];
  const handlers = {
    onCancel: () => void calls.push('cancel'),
    onStopToDraft: () => void calls.push('stop'),
    onStopAndSend: () => void calls.push('stop-send'),
  };
  await withBar(handlers, () => {
    for (const name of ['cancel', 'stop', 'stop-send']) shown.get(id(name))?.onPress?.();
  });
  assert.deepEqual(calls, ['cancel', 'stop', 'stop-send']);
  await withBar({ ...handlers, canStopAndSend: false }, () => {
    assert.equal(shown.has(id('stop-send')), false);
  });
});
