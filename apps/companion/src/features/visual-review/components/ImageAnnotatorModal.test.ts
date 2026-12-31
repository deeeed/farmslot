import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ComponentProps, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { GatewayVoiceSttCapability } from '@farmslot/protocol';

import type { ImageAnnotatorModal } from './ImageAnnotatorModal';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  value?: string;
  onPress?: () => void;
  onChangeText?: (value: string) => void;
}

const pressHandlers = new Map<string, () => void>();
const copiedStrings: string[] = [];
const ENABLED_STT: GatewayVoiceSttCapability = {
  enabled: true,
  maxBytes: 1_000_000,
  maxDurationSec: 60,
  acceptedMimeTypes: ['audio/mp4'],
};
const DISABLED_STT: GatewayVoiceSttCapability = {
  enabled: false,
  maxBytes: 0,
  maxDurationSec: 0,
  acceptedMimeTypes: [],
};

let connectionStoreState: {
  status: 'connected' | 'disconnected';
  gatewayVoiceStt: GatewayVoiceSttCapability | null;
} = {
  status: 'connected',
  gatewayVoiceStt: ENABLED_STT,
};
let lastCanvasProps: Record<string, unknown> | null = null;
let lastInspectorProps: Record<string, unknown> | null = null;
let lastVoiceOptions: Record<string, unknown> | null = null;

function primitive(tag: string) {
  return ({ children, testID, disabled, onPress }: PrimitiveProps) => {
    if (testID && onPress && !disabled) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled }, children);
  };
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

// Skia draws the recording wave; NativeVoiceDictationBar.test.ts covers its shape.
mock.module('@siteed/audio-ui', {
  namedExports: { SPEECH_AMPLITUDE_RANGE: { min: 0, max: 0.2 }, WaveformPreview: () => null },
});

mock.module('expo-clipboard', {
  namedExports: {
    setStringAsync: async (value: string) => {
      copiedStrings.push(value);
    },
  },
});

mock.module('react-native', {
  namedExports: {
    ActivityIndicator: () => React.createElement('span', { 'data-testid': 'activity-indicator' }),
    Image: {
      getSize: () => undefined,
      getSizeWithHeaders: () => undefined,
    },
    KeyboardAvoidingView: primitive('div'),
    Linking: { openSettings: async () => undefined },
    Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) =>
      visible ? React.createElement('section', { 'data-testid': 'rn-modal' }, children) : null,
    Platform: { OS: 'ios' },
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    TextInput: ({ testID, value }: PrimitiveProps) =>
      React.createElement('textarea', { 'data-testid': testID, defaultValue: value }),
    View: primitive('div'),
  },
});

mock.module('react-native-gesture-handler', {
  namedExports: {
    GestureHandlerRootView: primitive('div'),
    LegacyScrollView: primitive('div'),
  },
});

mock.module('react-native-reanimated', {
  defaultExport: {
    View: primitive('div'),
    createAnimatedComponent: (Component: React.ComponentType<PrimitiveProps>) => Component,
  },
  namedExports: {
    Easing: { inOut: (fn: unknown) => fn, ease: (v: number) => v },
    cancelAnimation: () => undefined,
    interpolate: (_value: number, _input: number[], output: number[]) => output[0] ?? 0,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useSharedValue: <T>(initial: T) => ({ value: initial }),
    withRepeat: <T>(value: T) => value,
    withSpring: <T>(value: T) => value,
    withTiming: <T>(value: T) => value,
  },
});

mock.module('../../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});

mock.module('react-native-safe-area-context', {
  namedExports: {
    SafeAreaView: primitive('div'),
  },
});

let artifactImageReadOverride: 'url' | 'ready' | 'reading' | 'mismatch' | 'unavailable' = 'url';

mock.module('../../../hooks/useHeldContent', {
  namedExports: {
    useArtifactImageSource: (uri: string, headers?: Record<string, string>) => ({
      source: headers ? { uri, headers } : { uri },
      read: artifactImageReadOverride,
    }),
  },
});

mock.module('../../../store/connection', {
  namedExports: {
    useConnectionStore: (selector: (state: typeof connectionStoreState) => unknown) =>
      selector(connectionStoreState),
  },
});

mock.module('../../native-conversation/use-local-voice-dictation', {
  namedExports: {
    useLocalVoiceDictation: (options: Record<string, unknown>) => {
      lastVoiceOptions = options;
      return {
        phase: 'idle',
        statusMessage: null,
        permissionBlocked: false,
        downloadProgress: null,
        canDownloadInline: false,
        elapsedMs: 0,
        waveformBars: [],
        modelName: null,
        active: false,
        showBar: false,
        canStopAndSend: false,
        micButton: {
          disabled: false,
          active: false,
          busy: false,
          needsSetup: false,
          accessibilityLabel: 'Dictate via gateway',
        },
        toggleDictation: () => undefined,
        stopToDraft: () => undefined,
        stopAndSend: () => undefined,
        cancelDictation: () => undefined,
        downloadVoiceModel: () => undefined,
        dismissStatus: () => undefined,
      };
    },
  },
});

// Its recordings live in an app-wide store with native modules behind it.
mock.module('../use-annotator-voice-clips', {
  namedExports: {
    ANNOTATOR_CLIP_SCOPE: 'universal-annotator',
    annotatorClipField: (target: string, id = '') => `${target}|${id}`,
    useAnnotatorVoiceClips: () => ({
      cells: { clips: [] },
      deliverSpoken: async (send: () => unknown) => void (await send()),
    }),
  },
});
mock.module('../../voice-clips/components/VoiceClipList', {
  namedExports: { VoiceClipList: () => null },
});

mock.module('./AnnotationCanvas', {
  namedExports: {
    AnnotationCanvas: (props: Record<string, unknown>) => {
      lastCanvasProps = props;
      return React.createElement('div', { 'data-testid': 'mock-annotation-canvas' });
    },
  },
});

mock.module('./AnnotationInspector', {
  namedExports: {
    AnnotationInspector: (props: Record<string, unknown>) => {
      lastInspectorProps = props;
      return React.createElement(
        'div',
        { 'data-testid': 'mock-annotation-inspector' },
        props.noteAccessory as ReactNode,
      );
    },
  },
});

async function renderModal(props: ComponentProps<typeof ImageAnnotatorModal>): Promise<string> {
  pressHandlers.clear();
  lastCanvasProps = null;
  lastInspectorProps = null;
  lastVoiceOptions = null;
  const { ImageAnnotatorModal: ModalComponent } = await import('./ImageAnnotatorModal');
  return renderToStaticMarkup(React.createElement(ModalComponent, props));
}

test('shows digest verification error instead of rendering canvas on sha256 mismatch', async () => {
  artifactImageReadOverride = 'mismatch';
  try {
    const markup = await renderModal({
      visible: true,
      target: {
        uri: 'https://gw.test/artifacts/shot.png',
        artifactPath: 'artifacts/shot.png',
        sha256: 'deadbeef',
      },
      onClose: () => undefined,
    });
    assert.match(markup, /data-testid="universal-annotator-image-error"/);
    assert.doesNotMatch(markup, /data-testid="mock-annotation-canvas"/);
  } finally {
    artifactImageReadOverride = 'url';
  }
});

test('renders AnnotationCanvas, AnnotationInspector, and gateway voice dictation when STT is enabled', async () => {
  connectionStoreState = {
    status: 'connected',
    gatewayVoiceStt: ENABLED_STT,
  };
  const markup = await renderModal({
    visible: true,
    target: {
      uri: 'file:///tmp/photo.png',
      label: 'Login screen',
      width: 390,
      height: 844,
    },
    primaryActionLabel: 'Add to draft',
    onSubmit: () => undefined,
    onClose: () => undefined,
  });

  assert.match(markup, /data-testid="universal-image-annotator-modal"/);
  assert.match(markup, /data-testid="mock-annotation-canvas"/);
  assert.match(markup, /data-testid="mock-annotation-inspector"/);
  assert.match(markup, /data-testid="universal-annotator-voice-dictate"/);
  assert.match(markup, /data-testid="universal-annotator-notes-toggle"/);
  assert.match(markup, /Notes \(0\)/);
  assert.match(markup, /Login screen/);
  assert.ok(lastCanvasProps);
  assert.equal(lastCanvasProps.fullWidth, false);
  assert.ok(lastInspectorProps);
  assert.ok(lastVoiceOptions);
  assert.equal(lastVoiceOptions.canSendInput, false);
});

test('falls back cleanly to plain text input when gateway voice STT is unavailable or offline', async () => {
  connectionStoreState = {
    status: 'connected',
    gatewayVoiceStt: DISABLED_STT,
  };
  const disabledMarkup = await renderModal({
    visible: true,
    target: { uri: 'file:///tmp/photo.png', label: 'Checkout' },
    onSubmit: () => undefined,
    onClose: () => undefined,
  });
  assert.doesNotMatch(disabledMarkup, /data-testid="universal-annotator-voice-dictate"/);
  assert.match(disabledMarkup, /data-testid="universal-annotator-overall-note"/);
  assert.equal(lastVoiceOptions, null);

  connectionStoreState = {
    status: 'disconnected',
    gatewayVoiceStt: ENABLED_STT,
  };
  const offlineMarkup = await renderModal({
    visible: true,
    target: { uri: 'file:///tmp/photo.png', label: 'Checkout' },
    onSubmit: () => undefined,
    onClose: () => undefined,
  });
  assert.doesNotMatch(offlineMarkup, /data-testid="universal-annotator-voice-dictate"/);
  assert.equal(lastVoiceOptions, null);
});

test('renders disabled reason and secondary/copy actions for completed run evidence', async () => {
  connectionStoreState = { status: 'connected', gatewayVoiceStt: null };
  const markup = await renderModal({
    visible: true,
    target: {
      uri: 'https://gw.test/artifacts/after.png',
      label: 'After capture',
      artifactPath: 'artifacts/after.png',
      runId: 'run-5',
    },
    primaryActionLabel: 'Send to worker',
    primaryActionDisabledReason: 'Run run-5 is completed; copy or draft to Co-Pilot instead.',
    onSubmit: () => undefined,
    secondaryActionLabel: 'Draft to Co-Pilot',
    onSecondaryAction: () => undefined,
    showCopyAction: true,
    onClose: () => undefined,
  });

  assert.match(markup, /data-testid="universal-annotator-disabled-reason"/);
  assert.match(markup, /data-testid="universal-annotator-submit"[^>]*disabled/);
  assert.match(markup, /data-testid="universal-annotator-secondary"[^>]*><span>Draft to Co-Pilot/);
  assert.match(markup, /data-testid="universal-annotator-copy"[^>]*><span>Copy/);
});

test('renders nothing when closed or without target', async () => {
  const closed = await renderModal({
    visible: false,
    target: { uri: 'file:///tmp/a.png' },
    onClose: () => undefined,
  });
  assert.equal(closed, '');

  const noTarget = await renderModal({
    visible: true,
    target: null,
    onClose: () => undefined,
  });
  assert.equal(noTarget, '');
});
