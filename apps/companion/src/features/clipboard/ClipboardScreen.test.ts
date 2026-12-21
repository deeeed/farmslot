import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { Href } from 'expo-router';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DropItem } from '@farmslot/protocol';

import {
  collapsibleHeaderScrollStub,
  collapsibleHeaderStub,
} from '../../components/collapsible-header.fixtures';

import {
  deriveClipboardSources,
  dropArtifactContentUrl,
  dropArtifactViewerUrl,
  filterDrops,
  findRequestedArtifactDrop,
  isAllowedDropArtifactWebViewUrl,
} from './clipboard-model';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityRole?: string;
  onPress?: () => void;
  value?: string;
  placeholder?: string;
  visible?: boolean;
}

const pressByTestId = new Map<string, () => void>();
const inlineLinkPressHandlers: Array<{ text: string; onPress: () => void }> = [];
const pushedRoutes: Href[] = [];
const openedExternalUrls: string[] = [];
const copiedStrings: string[] = [];
let mockClips: DropItem[] = [];
let mockSearchParams: { drop?: string | string[] } = {};

mock.module('react-native', {
  namedExports: {
    Modal: ({ children, visible }: PrimitiveProps) =>
      visible ? React.createElement('div', { 'data-modal': 'true' }, children) : null,
    Platform: {
      OS: 'ios',
      select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default,
    },
    Pressable: ({ children, testID, onPress }: PrimitiveProps) => {
      if (testID && onPress) pressByTestId.set(testID, onPress);
      return React.createElement('button', { 'data-testid': testID }, children);
    },
    ScrollView: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
    StatusBar: { currentHeight: 0 },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5 },
    Text: ({ children, testID, accessibilityRole, onPress }: PrimitiveProps) => {
      if (accessibilityRole === 'link' && onPress) {
        inlineLinkPressHandlers.push({ text: String(children), onPress });
      }
      return React.createElement(
        'span',
        { 'data-testid': testID, 'data-role': accessibilityRole },
        children,
      );
    },
    TextInput: ({ testID, value, placeholder }: PrimitiveProps) =>
      React.createElement('input', { 'data-testid': testID, value, placeholder }),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('react-native-reanimated', {
  defaultExport: {
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
    Text: ({ children, testID }: PrimitiveProps) =>
      React.createElement('span', { 'data-testid': testID }, children),
    ScrollView: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
    createAnimatedComponent: (Component: React.ComponentType<PrimitiveProps>) => Component,
  },
  namedExports: {
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: (_value: number, _input: number[], output: number[]) => output[0] ?? 0,
    useAnimatedProps: (fn: () => Record<string, unknown>) => fn(),
    useAnimatedRef: () => ({ current: null }),
    useAnimatedScrollHandler: () => () => undefined,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
    useDerivedValue: <T>(fn: () => T) => ({ value: fn() }),
    useSharedValue: <T>(initial: T) => ({ value: initial }),
    withSpring: <T>(value: T) => value,
    withTiming: <T>(value: T) => value,
  },
});

mock.module('../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
    triggerImpactLight: () => undefined,
  },
});

mock.module('react-native-webview', {
  namedExports: {
    WebView: ({ testID, source }: { testID?: string; source?: { uri?: string } }) =>
      React.createElement('iframe', { 'data-testid': testID, src: source?.uri }),
  },
});

mock.module('react-native-gesture-handler', {
  namedExports: {
    GestureHandlerRootView: ({ children }: { children?: ReactNode }) =>
      React.createElement('div', null, children),
  },
});

// The native markdown view needs codegen'd native components; the modal's choice of it is under test.
mock.module('../../t3/features/files/FileMarkdownPreview', {
  namedExports: {
    FileMarkdownPreview: ({ markdown }: { markdown: string }) =>
      React.createElement('article', { 'data-testid': 'file-markdown-preview' }, markdown),
  },
});

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('expo-clipboard', {
  namedExports: {
    setStringAsync: async (value: string) => {
      copiedStrings.push(value);
      return true;
    },
  },
});

mock.module('expo-linking', {
  namedExports: {
    openURL: async (href: string) => {
      openedExternalUrls.push(href);
      return true;
    },
  },
});

mock.module('expo-router', {
  namedExports: {
    useLocalSearchParams: () => mockSearchParams,
    useRouter: () => ({
      push: (href: Href) => pushedRoutes.push(href),
    }),
  },
});

mock.module('react-native-safe-area-context', {
  namedExports: {
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  },
});

const headerPrimitive = ({ children, testID }: PrimitiveProps) =>
  React.createElement('div', { 'data-testid': testID }, children);
mock.module('../../components/CollapsibleHeader', {
  namedExports: collapsibleHeaderStub(headerPrimitive),
});
mock.module('../../components/use-collapsible-header-scroll', {
  namedExports: collapsibleHeaderScrollStub(),
});
mock.module('../../components/FallbackHeaderBack', {
  namedExports: { FallbackHeaderBack: () => React.createElement('nav', { 'data-testid': 'back' }) },
});

mock.module('../../hooks/useShownMarker', {
  namedExports: {
    useShownMarker: () => {},
  },
});

mock.module('./use-clips', {
  namedExports: {
    useDrops: () => ({ status: 'ready', data: { drops: mockClips } }),
    useDropOpenContext: () => ({
      workspaceKey: 'ws-key-test',
      authorityEpoch: 7,
      gatewayUrl: 'wss://farm.example.test/ws',
      authHeaders: { Authorization: 'Bearer secret-token' },
    }),
  },
});

test('ClipboardScreen renders artifact cards, filter pills, Open/Copy link, and routes inline Farmslot links', async () => {
  const { default: ClipboardScreen } = await import('./ClipboardScreen');

  mockClips = [
    {
      id: 'art-1',
      kind: 'artifact',
      label: 'Farm Board',
      text: 'Farm Board',
      principalId: 'farm-automation',
      source: 'lead',
      sourceKind: 'copilot',
      tags: ['board', 'daily'],
      slug: 'farm-board',
      visibility: 'farm',
      artifact: {
        contentType: 'text/html',
        fileName: 'board.html',
        byteLength: 2048,
        sha256: 'a'.repeat(64),
        path: '/api/drops/art-1/content',
      },
      createdAt: '2026-12-03T00:05:00.000Z',
    },
    {
      id: 'web-1',
      kind: 'link',
      label: 'Play Store',
      text: 'https://play.google.com/store/apps/details?id=net.siteed',
      principalId: 'farm-automation',
      source: 'lane-1',
      createdAt: '2026-12-03T00:00:00.000Z',
    },
    {
      id: 'deep-1',
      kind: 'link',
      label: 'Audiolab run',
      text: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=run-77',
      principalId: 'farm-automation',
      source: 'lane-2',
      createdAt: '2026-12-03T00:01:00.000Z',
    },
    {
      id: 'copilot-1',
      kind: 'link',
      text: 'farmslot://copilot?draft=Check%20lane-2',
      principalId: 'farm-automation',
      source: 'lane-2',
      createdAt: '2026-12-03T00:02:00.000Z',
    },
    {
      id: 'text-1',
      kind: 'text',
      label: 'Mixed note',
      text: 'Inspect farmslot://view/#run/run-88 and https://example.com/report.',
      principalId: 'arthur',
      createdAt: '2026-12-03T00:03:00.000Z',
    },
    {
      id: 'text-2',
      kind: 'text',
      label: 'Standalone deep link',
      text: 'farmslot://copilot?draft=Check%20now!',
      principalId: 'arthur',
      createdAt: '2026-12-03T00:04:00.000Z',
    },
  ];

  pressByTestId.clear();
  inlineLinkPressHandlers.length = 0;
  pushedRoutes.length = 0;
  openedExternalUrls.length = 0;
  copiedStrings.length = 0;

  const markup = renderToStaticMarkup(React.createElement(ClipboardScreen));

  // The collapsible header leads: back in the bar, the large title, then search below it.
  const order = ['data-testid="back"', 'companion-large-title', 'clip-search-input'].map((id) =>
    markup.indexOf(id),
  );
  assert.ok(
    order.every((at) => at >= 0),
    'back, title and search are all on screen',
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
  );
  // Kind filter pills, source/lane pills, and search bar are rendered.
  assert.match(markup, /data-testid="clip-search-input"/);
  assert.match(markup, /data-testid="clip-filter-kind-all"/);
  assert.match(markup, /data-testid="clip-filter-kind-artifact"/);
  assert.match(markup, /data-testid="clip-filter-kind-link"/);
  assert.match(markup, /data-testid="clip-filter-kind-text"/);
  assert.match(markup, /data-testid="clip-filter-source-lead"/);
  assert.match(markup, /data-testid="clip-filter-source-lane-1"/);
  assert.match(markup, /data-testid="clip-filter-source-lane-2"/);

  // Artifact card shows HTML badge, label, source/sourceKind, slug, tags, Open, and Copy link.
  assert.match(markup, /data-testid="clip-artifact-art-1"/);
  assert.match(markup, />HTML</);
  assert.match(markup, /Farm Board/);
  assert.match(markup, /lead · copilot/);
  assert.match(markup, /\/farm-board/);
  assert.match(markup, /#board/);
  assert.match(markup, /#daily/);
  assert.match(markup, /data-testid="clip-open-art-1"[^>]*>.*Open/);
  assert.match(markup, /data-testid="clip-copy-art-1"[^>]*>.*Copy link/);

  // Copying an artifact link gives its /drops/ viewer URL with no auth token leaked.
  pressByTestId.get('clip-copy-art-1')?.();
  await Promise.resolve();
  assert.deepEqual(copiedStrings, ['https://farm.example.test/drops/farm-board']);

  // Web link card shows both Open and Copy buttons plus host subtitle.
  assert.match(
    markup,
    /data-testid="clip-open-web-1"[^>]*><i data-icon="open-outline"><\/i><span>Open<\/span>/,
  );
  assert.match(markup, /data-testid="clip-copy-web-1"/);
  assert.match(markup, /play\.google\.com · lane-1/);

  // Deep link card shows Open in app + Copy plus clear Farmslot subtitle.
  assert.match(
    markup,
    /data-testid="clip-open-deep-1"[^>]*><i data-icon="arrow-forward-outline"><\/i><span>Open in app<\/span>/,
  );
  assert.match(markup, /data-testid="clip-copy-deep-1"/);
  assert.match(markup, /Farmslot · Slot macpro-audiolab-1 · Run run-77 · lane-2/);

  // Co-Pilot draft deep link shows clear Co-Pilot draft subtitle.
  assert.match(markup, /Farmslot · Co-Pilot draft/);

  // Triggering Open on web link opens externally.
  pressByTestId.get('clip-open-web-1')?.();
  await Promise.resolve();
  assert.deepEqual(openedExternalUrls, [
    'https://play.google.com/store/apps/details?id=net.siteed',
  ]);

  // Triggering Open in app on slot deep link pushes the exact Companion slot workspace route.
  pressByTestId.get('clip-open-deep-1')?.();
  await Promise.resolve();
  assert.deepEqual(pushedRoutes[0], {
    pathname: '/workspace/slot/[slotId]/slot',
    params: { slotId: 'macpro-audiolab-1', runId: 'run-77' },
  });

  // Triggering Open in app on Co-Pilot draft link routes to Co-Pilot with handoffId.
  pressByTestId.get('clip-open-copilot-1')?.();
  await Promise.resolve();
  const copilotRoute = pushedRoutes[1];
  assert.ok(
    typeof copilotRoute === 'object' && copilotRoute !== null && 'pathname' in copilotRoute,
  );
  assert.equal(copilotRoute.pathname, '/(tabs)/copilot');
  assert.equal(typeof copilotRoute.params?.handoffId, 'string');

  // Inline links inside plain-text clips handle both Farmslot deep links and web URLs.
  const inlineDeep = inlineLinkPressHandlers.find(
    (entry) => entry.text === 'farmslot://view/#run/run-88',
  );
  const inlineWeb = inlineLinkPressHandlers.find(
    (entry) => entry.text === 'https://example.com/report',
  );
  assert.ok(inlineDeep, 'expected inline Farmslot deep link');
  assert.ok(inlineWeb, 'expected inline web link');
  inlineDeep.onPress();
  inlineWeb.onPress();
  await Promise.resolve();
  assert.deepEqual(pushedRoutes[2], {
    pathname: '/workspace/run/[runId]/evidence',
    params: { runId: 'run-88' },
  });
  assert.deepEqual(openedExternalUrls, [
    'https://play.google.com/store/apps/details?id=net.siteed',
    'https://example.com/report',
  ]);

  // Standalone text clip URL preserves trailing punctuation (`!`) identically to ClipBanner.
  const standaloneDeep = inlineLinkPressHandlers.find(
    (entry) => entry.text === 'farmslot://copilot?draft=Check%20now!',
  );
  assert.ok(standaloneDeep, 'expected standalone Farmslot deep link with trailing !');
  standaloneDeep.onPress();
  await Promise.resolve();
  const standaloneRoute = pushedRoutes[3];
  assert.ok(
    typeof standaloneRoute === 'object' &&
      standaloneRoute !== null &&
      'pathname' in standaloneRoute,
  );
  assert.equal(standaloneRoute.pathname, '/(tabs)/copilot');

  // Deep-linking with `?drop=<slug>` auto-opens the matching artifact modal cleanly.
  mockSearchParams = { drop: 'farm-board' };
  const deepLinkedMarkup = renderToStaticMarkup(React.createElement(ClipboardScreen));
  assert.match(deepLinkedMarkup, /data-testid="clip-artifact-modal"/);
  assert.match(
    deepLinkedMarkup,
    /data-testid="clip-artifact-webview"[^>]*src="https:\/\/farm\.example\.test\/api\/drops\/art-1\/content"/,
  );
  mockClips = [
    ...mockClips,
    {
      id: 'art-md',
      kind: 'artifact',
      label: 'Release notes',
      text: 'Release notes',
      principalId: 'farm-automation',
      slug: 'release-notes',
      artifact: {
        contentType: 'text/markdown',
        fileName: 'notes.md',
        byteLength: 64,
        sha256: 'b'.repeat(64),
        path: '/api/drops/art-md/content',
      },
      createdAt: '2026-12-03T00:06:00.000Z',
    },
  ];
  mockSearchParams = { drop: 'release-notes' };
  const markdownMarkup = renderToStaticMarkup(React.createElement(ClipboardScreen));
  assert.match(markdownMarkup, /data-testid="clip-artifact-modal"/);
  assert.match(markdownMarkup, /Loading markdown…/);
  assert.doesNotMatch(markdownMarkup, /clip-artifact-webview/);
  mockSearchParams = {};
});

test('clipboard-model filters by kind, source/lane, search and locks down artifact WebView navigation', () => {
  const sample: DropItem[] = [
    {
      id: 'a1',
      kind: 'artifact',
      label: 'Cluster Dashboard',
      text: 'Cluster Dashboard',
      principalId: 'bot',
      source: 'sparks',
      sourceKind: 'tmux',
      tags: ['gpu', 'board'],
      slug: 'sparks-board',
      artifact: {
        contentType: 'image/svg+xml',
        fileName: 'cluster.svg',
        byteLength: 512,
        sha256: 'b'.repeat(64),
        path: '/api/drops/a1/content',
      },
      createdAt: '2026-12-03T01:00:00.000Z',
    },
    {
      id: 'l1',
      kind: 'link',
      label: 'PR 42',
      text: 'https://github.com/deeeed/farmslot/pull/42',
      principalId: 'bot',
      source: 'lead',
      createdAt: '2026-12-03T02:00:00.000Z',
    },
    {
      id: 't1',
      kind: 'text',
      label: 'Note',
      text: 'Check GPU temps',
      principalId: 'arthur',
      source: 'sparks',
      createdAt: '2026-12-03T03:00:00.000Z',
    },
  ];

  assert.deepEqual(deriveClipboardSources(sample), ['sparks', 'lead']);
  assert.deepEqual(
    filterDrops(sample, { kind: 'artifact', source: '', search: '' }).map((c) => c.id),
    ['a1'],
  );
  assert.deepEqual(
    filterDrops(sample, { kind: 'all', source: 'sparks', search: '' }).map((c) => c.id),
    ['a1', 't1'],
  );
  assert.deepEqual(
    filterDrops(sample, { kind: 'all', source: '', search: 'gpu' }).map((c) => c.id),
    ['a1', 't1'],
  );
  assert.deepEqual(
    filterDrops(sample, { kind: 'all', source: '', search: 'sparks-board' }).map((c) => c.id),
    ['a1'],
  );

  const viewerUrl = dropArtifactViewerUrl('wss://gw.test/ws', sample[0]!);
  const contentUrl = dropArtifactContentUrl('wss://gw.test/ws', sample[0]!);
  assert.equal(viewerUrl, 'https://gw.test/drops/sparks-board');
  assert.equal(contentUrl, 'https://gw.test/api/drops/a1/content');

  // Items with canonical /api/drops/ paths (or no explicit path) resolve to /drops/<slug>.
  assert.equal(
    dropArtifactViewerUrl('wss://gw.test/ws', {
      id: 'a2',
      slug: 'live-board',
      artifact: {
        contentType: 'text/html',
        byteLength: 100,
        sha256: 'c'.repeat(64),
        path: '/api/drops/a2/content',
      },
    }),
    'https://gw.test/drops/live-board',
  );
  assert.equal(
    dropArtifactViewerUrl('wss://gw.test/ws', { id: 'a2', slug: 'live-board' }),
    'https://gw.test/drops/live-board',
  );

  // findRequestedArtifactDrop resolves matching artifacts by id or slug and ignores non-artifacts.
  assert.equal(findRequestedArtifactDrop(sample, 'sparks-board')?.id, 'a1');
  assert.equal(findRequestedArtifactDrop(sample, ['a1'])?.id, 'a1');
  assert.equal(findRequestedArtifactDrop(sample, 'l1'), undefined);
  assert.equal(findRequestedArtifactDrop(sample, 'missing'), undefined);

  assert.equal(isAllowedDropArtifactWebViewUrl('about:blank', contentUrl!), true);
  assert.equal(
    isAllowedDropArtifactWebViewUrl('https://gw.test/api/drops/a1/content', contentUrl!),
    true,
  );
  assert.equal(
    isAllowedDropArtifactWebViewUrl('https://gw.test/api/drops/a1/content#top', contentUrl!),
    true,
  );
  assert.equal(
    isAllowedDropArtifactWebViewUrl('https://gw.test/api/file?slotId=1', contentUrl!),
    false,
  );
  assert.equal(isAllowedDropArtifactWebViewUrl('https://evil.example', contentUrl!), false);
  assert.equal(isAllowedDropArtifactWebViewUrl('javascript:alert(1)', contentUrl!), false);
  assert.equal(isAllowedDropArtifactWebViewUrl('file:///etc/passwd', contentUrl!), false);
});
