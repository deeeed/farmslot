import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { Href } from 'expo-router';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Clip } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityRole?: string;
  onPress?: () => void;
}

const pressByTestId = new Map<string, () => void>();
const inlineLinkPressHandlers: Array<{ text: string; onPress: () => void }> = [];
const pushedRoutes: Href[] = [];
const openedExternalUrls: string[] = [];
let mockClips: Clip[] = [];

mock.module('react-native', {
  namedExports: {
    Pressable: ({ children, testID, onPress }: PrimitiveProps) => {
      if (testID && onPress) pressByTestId.set(testID, onPress);
      return React.createElement('button', { 'data-testid': testID }, children);
    },
    ScrollView: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
    StyleSheet: { create: (styles: unknown) => styles },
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
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('expo-clipboard', {
  namedExports: {
    setStringAsync: async () => true,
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

mock.module('../../hooks/useShownMarker', {
  namedExports: {
    useShownMarker: () => {},
  },
});

mock.module('./use-clips', {
  namedExports: {
    useClips: () => ({ status: 'ready', data: { clips: mockClips } }),
    useClipOpenContext: () => ({ workspaceKey: 'ws-key-test', authorityEpoch: 7 }),
  },
});

test('ClipboardScreen renders Open/Open in app + Copy on link cards and routes inline Farmslot links', async () => {
  const { default: ClipboardScreen } = await import('./ClipboardScreen');

  mockClips = [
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

  const markup = renderToStaticMarkup(React.createElement(ClipboardScreen));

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
});
