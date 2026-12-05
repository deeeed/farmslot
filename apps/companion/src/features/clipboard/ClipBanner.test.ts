import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Clip } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();

mock.module('react-native', {
  namedExports: {
    Alert: { alert: () => {} },
    Pressable: ({ children, testID, accessibilityLabel, onPress }: PrimitiveProps) => {
      if (testID && onPress) pressHandlers.set(testID, onPress);
      return React.createElement(
        'button',
        { 'data-testid': testID, 'aria-label': accessibilityLabel },
        children,
      );
    },
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children, testID }: PrimitiveProps) =>
      React.createElement('span', { 'data-testid': testID }, children),
    View: ({ children, testID }: PrimitiveProps) =>
      React.createElement('div', { 'data-testid': testID }, children),
  },
});

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('expo-linking', {
  namedExports: {
    openURL: async () => true,
  },
});

mock.module('expo-router', {
  namedExports: {
    useRouter: () => ({ push: () => {} }),
    useSegments: () => [],
  },
});

mock.module('react-native-safe-area-context', {
  namedExports: {
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  },
});

mock.module('./use-clips', {
  namedExports: {
    useDrops: () => ({ status: 'ready', data: { clips: [] } }),
    useClips: () => ({ status: 'ready', data: { clips: [] } }),
    useDropOpenContext: () => ({ workspaceKey: 'ws-key', authorityEpoch: 1 }),
    useClipOpenContext: () => ({ workspaceKey: 'ws-key', authorityEpoch: 1 }),
  },
});

function makeClip(overrides: Partial<Clip>): Clip {
  return {
    id: 'clip-1',
    kind: 'link',
    text: 'https://play.google.com/store/apps',
    principalId: 'farm-automation',
    createdAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

test('ClipBannerCard shows direct Open action for web links and Go action for Farmslot deep links', async () => {
  const {
    CLIP_BANNER_ACTIONABLE_SHOWN_MS,
    CLIP_BANNER_SHOWN_MS,
    ClipBannerCard,
    clipBannerDurationMs,
  } = await import('./ClipBanner');

  const openedLinks: string[] = [];
  let openedClipboard = 0;

  // Web link clip
  pressHandlers.clear();
  const webClip = makeClip({
    label: 'Play Store build',
    text: 'https://play.google.com/store/apps/details?id=net.siteed',
  });
  assert.equal(clipBannerDurationMs(webClip), CLIP_BANNER_ACTIONABLE_SHOWN_MS);
  const webMarkup = renderToStaticMarkup(
    React.createElement(ClipBannerCard, {
      clip: webClip,
      topOffset: 12,
      onOpenClipboard: () => {
        openedClipboard += 1;
      },
      onOpenLink: (text) => openedLinks.push(text),
    }),
  );
  assert.match(webMarkup, /data-testid="clip-banner-open"/);
  assert.match(webMarkup, /data-icon="open-outline"/);
  assert.match(webMarkup, />Open</);
  assert.match(webMarkup, /play\.google\.com/);
  pressHandlers.get('clip-banner-open')?.();
  pressHandlers.get('clip-banner-body')?.();
  assert.deepEqual(openedLinks, [webClip.text]);
  assert.equal(openedClipboard, 1);

  // Farmslot deep link clip (even when pushed as plain text with a single URL)
  pressHandlers.clear();
  const deepClip = makeClip({
    kind: 'text',
    label: 'Audiolab slot',
    text: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=run-7',
  });
  assert.equal(clipBannerDurationMs(deepClip), CLIP_BANNER_ACTIONABLE_SHOWN_MS);
  const deepMarkup = renderToStaticMarkup(
    React.createElement(ClipBannerCard, {
      clip: deepClip,
      topOffset: 12,
      onOpenClipboard: () => {
        openedClipboard += 1;
      },
      onOpenLink: (text) => openedLinks.push(text),
    }),
  );
  assert.match(deepMarkup, /New Farmslot link/);
  assert.match(deepMarkup, /data-testid="clip-banner-open"/);
  assert.match(deepMarkup, /data-icon="arrow-forward-outline"/);
  assert.match(deepMarkup, />Go</);
  assert.match(deepMarkup, /Farmslot · Slot macpro-audiolab-1 · Run run-7/);
  pressHandlers.get('clip-banner-open')?.();
  assert.deepEqual(openedLinks, [webClip.text, deepClip.text]);

  // Plain-text non-URL clip and unsupported Farmslot deep link do not offer a broken Open button
  for (const nonActionable of [
    makeClip({ kind: 'text', text: 'yarn farmslot fleet', label: 'Command' }),
    makeClip({ kind: 'link', text: 'farmslot://unknown/screen', label: 'Unknown' }),
  ]) {
    assert.equal(clipBannerDurationMs(nonActionable), CLIP_BANNER_SHOWN_MS);
    const markup = renderToStaticMarkup(
      React.createElement(ClipBannerCard, {
        clip: nonActionable,
        topOffset: 12,
        onOpenClipboard: () => {},
        onOpenLink: () => {},
      }),
    );
    assert.doesNotMatch(markup, /data-testid="clip-banner-open"/);
  }
});
