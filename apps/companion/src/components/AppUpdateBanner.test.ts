import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { AppUpdateStatus } from '../store/app-updates-model';

interface MockUpdatesState {
  status: AppUpdateStatus;
  bannerVisible: boolean;
  downloadedUpdateId: string | null;
  downloadedUpdateMessage: string | null;
  reloadDownloadedUpdate: () => Promise<void>;
  dismissBanner: () => void;
}

let updatesMockState: MockUpdatesState = {
  status: 'idle',
  bannerVisible: false,
  downloadedUpdateId: null,
  downloadedUpdateMessage: null,
  reloadDownloadedUpdate: async () => undefined,
  dismissBanner: () => undefined,
};

let mockBottomInset = 16;
let impactHapticCalls = 0;
let selectionHapticCalls = 0;

function HostElement(tag: string) {
  return function Stub(props: Record<string, unknown> & { children?: ReactNode }) {
    const attrs: Record<string, unknown> = {};
    if (typeof props.testID === 'string') attrs['data-testid'] = props.testID;
    if (typeof props.accessibilityLabel === 'string')
      attrs['aria-label'] = props.accessibilityLabel;
    if (typeof props.name === 'string') attrs['data-icon'] = props.name;
    return React.createElement(tag, attrs, props.children);
  };
}

mock.module('@expo/vector-icons', { namedExports: { Ionicons: HostElement('span') } });
mock.module('react-native', {
  namedExports: {
    ActivityIndicator: HostElement('span'),
    Pressable: HostElement('button'),
    StyleSheet: { create: <T>(styles: T) => styles },
    Text: HostElement('span'),
    View: HostElement('div'),
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: {
    useSafeAreaInsets: () => ({ top: 20, bottom: mockBottomInset, left: 0, right: 0 }),
  },
});
mock.module('../lib/haptics', {
  namedExports: {
    triggerImpactLight: () => {
      impactHapticCalls += 1;
    },
    triggerSelectionHaptic: () => {
      selectionHapticCalls += 1;
    },
  },
});
mock.module('../lib/theme', {
  namedExports: {
    colors: new Proxy({}, { get: () => '#111111' }),
    fonts: { sizeXs: 11, sizeSm: 13 },
    radii: { sm: 6, md: 10, pill: 999 },
    spacing: { xs: 4, sm: 8, md: 12, lg: 16 },
  },
});
mock.module('../hooks/useAppUpdates', {
  namedExports: {
    useAppUpdates: () => updatesMockState,
  },
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findByTestID(node: unknown, testID: string): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findByTestID(child, testID);
      if (match) return match;
    }
    return null;
  }
  if ('props' in node && isRecord(node.props)) {
    if (node.props.testID === testID) return node.props;
    return findByTestID(node.props.children, testID);
  }
  return null;
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>(
      (acc, entry) => ({ ...acc, ...flattenStyle(entry) }),
      {},
    );
  }
  return isRecord(style) ? style : {};
}

test('AppUpdateBanner renders nothing when hidden or idle', async () => {
  const { AppUpdateBanner } = await import('./AppUpdateBanner');
  updatesMockState = {
    ...updatesMockState,
    status: 'idle',
    bannerVisible: false,
  };
  const html = renderToStaticMarkup(React.createElement(AppUpdateBanner));
  assert.equal(html, '');
});

test('AppUpdateBanner renders subtle downloading and restarting strips', async () => {
  const { AppUpdateBanner } = await import('./AppUpdateBanner');
  updatesMockState = {
    ...updatesMockState,
    status: 'downloading',
    bannerVisible: true,
  };
  const downloadingHtml = renderToStaticMarkup(React.createElement(AppUpdateBanner));
  assert.match(downloadingHtml, /data-testid="companion-update-banner"/);
  assert.match(downloadingHtml, /Downloading Companion update…/);
  assert.doesNotMatch(downloadingHtml, /companion-update-banner-restart/);

  updatesMockState = {
    ...updatesMockState,
    status: 'restarting',
    bannerVisible: true,
  };
  const restartingHtml = renderToStaticMarkup(React.createElement(AppUpdateBanner));
  assert.match(restartingHtml, /Restarting to apply update…/);
});

test('AppUpdateBanner renders high-contrast Update ready bar with subtitle, Restart, and Dismiss actions', async () => {
  const { AppUpdateBanner, AppUpdateBannerCard } = await import('./AppUpdateBanner');
  let restartCalls = 0;
  let dismissCalls = 0;
  impactHapticCalls = 0;
  selectionHapticCalls = 0;

  updatesMockState = {
    status: 'downloaded',
    bannerVisible: true,
    downloadedUpdateId: 'a1b2c3d4-9999',
    downloadedUpdateMessage: 'Faster timeline scrolling',
    reloadDownloadedUpdate: async () => {
      restartCalls += 1;
    },
    dismissBanner: () => {
      dismissCalls += 1;
    },
  };

  const html = renderToStaticMarkup(React.createElement(AppUpdateBanner));
  assert.match(html, /data-testid="companion-update-banner"/);
  assert.match(html, /Update ready/);
  assert.match(html, /Faster timeline scrolling/);
  assert.match(html, /data-testid="companion-update-banner-restart"/);
  assert.match(html, /Restart/);
  assert.match(html, /data-testid="companion-update-banner-dismiss"/);

  const tree = AppUpdateBannerCard({
    status: 'downloaded',
    subtitle: 'a1b2c3d4',
    bottomOffset: 80,
    onRestart: () => {
      restartCalls += 1;
    },
    onDismiss: () => {
      dismissCalls += 1;
    },
  });

  const restartProps = findByTestID(tree, 'companion-update-banner-restart');
  assert.ok(restartProps && typeof restartProps.onPress === 'function');
  restartProps.onPress();
  assert.equal(restartCalls, 1);
  assert.equal(impactHapticCalls, 1);

  const dismissProps = findByTestID(tree, 'companion-update-banner-dismiss');
  assert.ok(dismissProps && typeof dismissProps.onPress === 'function');
  dismissProps.onPress();
  assert.equal(dismissCalls, 1);
  assert.equal(selectionHapticCalls, 1);
});

test('AppUpdateBanner floats above the tab bar and clears the bottom-right FAB without covering headers', async () => {
  const {
    AppUpdateBanner,
    AppUpdateBannerCard,
    UPDATE_BANNER_FAB_CLEARANCE,
    UPDATE_BANNER_TAB_BAR_OFFSET,
  } = await import('./AppUpdateBanner');
  mockBottomInset = 16;
  updatesMockState = {
    ...updatesMockState,
    status: 'downloaded',
    bannerVisible: true,
    downloadedUpdateId: 'a1b2c3d4',
    downloadedUpdateMessage: null,
  };

  const bannerEl: ReactElement<{ bottomOffset: number }> | null = AppUpdateBanner();
  assert.ok(bannerEl);
  assert.equal(bannerEl.props.bottomOffset, mockBottomInset + UPDATE_BANNER_TAB_BAR_OFFSET);

  for (const status of ['downloading', 'downloaded', 'restarting'] as const) {
    const card = AppUpdateBannerCard({
      status,
      subtitle: 'a1b2c3d4',
      bottomOffset: 80,
      onRestart: () => undefined,
      onDismiss: () => undefined,
    });
    const rootProps = findByTestID(card, 'companion-update-banner');
    assert.ok(rootProps);
    const style = flattenStyle(rootProps.style);
    assert.equal(style.position, 'absolute');
    assert.equal(style.top, undefined);
    assert.equal(style.bottom, 80);
    assert.equal(style.left, 12);
    assert.equal(style.right, UPDATE_BANNER_FAB_CLEARANCE);
    assert.ok(typeof style.right === 'number' && style.right >= 72);
  }
});
