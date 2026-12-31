import assert from 'node:assert/strict';
import test, { beforeEach, mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import React, { act, type ReactNode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { MIN_CHECK_BUSY_MS } from '../store/companion-update-check-model';

import { installMinimalDom } from './minimal-dom.fixtures';

Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}
/** Props of the elements on screen, by testID. */
const shown = new Map<string, PrimitiveProps>();
let spinners = 0;
function Primitive(props: PrimitiveProps) {
  const { testID, children } = props;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, props);
    return () => void shown.delete(testID);
  });
  return React.createElement('div', {}, children);
}
function Spinner() {
  useLayoutEffect(() => {
    spinners += 1;
    return () => void (spinners -= 1);
  }, []);
  return null;
}
const animation = { duration: () => animation };
const gesture = {
  activeOffsetX: () => gesture,
  activeOffsetY: () => gesture,
  onUpdate: () => gesture,
  onEnd: () => gesture,
};
mock.module('react-native', {
  namedExports: {
    AccessibilityInfo: { announceForAccessibility: () => undefined },
    ActivityIndicator: Spinner,
    Linking: { openURL: async () => undefined },
    Platform: { OS: 'ios' },
    Pressable: Primitive,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: Primitive,
    View: Primitive,
  },
});
mock.module('react-native-gesture-handler', {
  namedExports: {
    Gesture: { Pan: () => gesture },
    GestureDetector: Primitive,
    GestureHandlerRootView: Primitive,
  },
});
mock.module('react-native-reanimated', {
  defaultExport: { View: Primitive },
  namedExports: {
    FadeInDown: animation,
    FadeInUp: animation,
    FadeOutDown: animation,
    FadeOutUp: animation,
    runOnJS: (run: unknown) => run,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
  },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 20, bottom: 16, left: 0, right: 0 }) },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: () => null } });
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
});
mock.module('./ConfirmSheet', { namedExports: { ConfirmSheet: () => null } });
mock.module('./WhatsNewModal', { namedExports: { WhatsNewModal: () => null } });
mock.module('./ui/LivePulseDot', { namedExports: { LivePulseDot: () => null } });
mock.module('./ui/ScalePressable', { namedExports: { ScalePressable: Primitive } });
mock.module('../hooks/useWhatsNewRuntime', {
  namedExports: { useManualWhatsNewPayload: () => null },
});
mock.module('../lib/app-environment', {
  namedExports: {
    getCompanionEnvironment: () => ({ isProduction: true, runtimeVersion: '0.19.0' }),
  },
});

/** What the update server and the release list answer next. */
let checkForUpdate: () => Promise<{ isAvailable: boolean }>;
let fetchedUpdate: { isNew: boolean; manifest?: { id: string } };
let releaseTags: () => Promise<Response>;
const release = (version: string) => async () =>
  new Response(JSON.stringify([{ ref: `refs/tags/companion-v${version}` }]));
mock.module('expo-updates', {
  namedExports: {
    UpdateInfoType: { NEW: 'new' },
    channel: 'production',
    checkForUpdateAsync: () => checkForUpdate(),
    fetchUpdateAsync: async () => fetchedUpdate,
    isEnabled: true,
    runtimeVersion: '0.19.0',
    updateId: 'update-1',
    useUpdates: () => ({ currentlyRunning: { updateId: 'update-1' } }),
  },
});
mock.method(globalThis, 'fetch', () => releaseTags());

const text = () => dom.container.textContent;
let dom: ReturnType<typeof installMinimalDom>;

beforeEach(async () => {
  const { useAppUpdatesStore } = await import('../store/app-updates');
  useAppUpdatesStore.getState().reset();
  checkForUpdate = async () => ({ isAvailable: false });
  fetchedUpdate = { isNew: true, manifest: { id: 'update-2' } };
  releaseTags = release('0.19.0');
});

/** Mounts `child` under the app root, optionally inside a native modal's window. */
async function withApp(
  child: () => ReactNode,
  { modal }: { modal: boolean },
  run: () => Promise<void>,
) {
  const { FeedbackRootView } = await import('./FeedbackOutlet');
  const { ModalFeedbackSlot } = await import('./modal-feedback-slot');
  mock.timers.enable({ apis: ['setTimeout'] });
  dom = installMinimalDom();
  const root = createRoot(dom.container);
  const window = modal
    ? React.createElement(
        Primitive,
        { testID: 'modal-window' },
        React.createElement(child),
        React.createElement(ModalFeedbackSlot),
      )
    : React.createElement(child);
  await act(async () => root.render(React.createElement(FeedbackRootView, null, window)));
  try {
    await run();
  } finally {
    await act(async () => root.unmount());
    dom.restore();
    mock.timers.reset();
  }
}

/** Lets everything that waits on no timer finish. */
async function flush() {
  for (let turn = 0; turn < 20; turn += 1) await setImmediate();
}

async function press(testID: string) {
  const target = shown.get(testID);
  assert.ok(target?.onPress && !target.disabled, `${testID} can be pressed`);
  const { onPress } = target;
  await act(async () => {
    onPress();
    await flush();
  });
}
const pass = (ms: number) =>
  act(async () => {
    mock.timers.tick(ms);
    await flush();
  });
const settle = () => pass(MIN_CHECK_BUSY_MS);

async function withCard(run: () => Promise<void>) {
  const { AppUpdateStatusCard } = await import('./AppUpdateStatusCard');
  await withApp(() => React.createElement(AppUpdateStatusCard), { modal: true }, run);
}

test('a fast check stays busy, then says no update is available inside the sheet', () =>
  withCard(async () => {
    assert.match(text(), /Last checked: never/);
    await press('app-update-check-button');
    // Both checks have answered by now; only the minimum busy time holds the button.
    assert.match(text(), /Checking…/);
    assert.equal(spinners, 1);
    assert.equal(shown.get('app-update-check-button')?.disabled, true);
    await pass(MIN_CHECK_BUSY_MS - 1);
    assert.match(text(), /Checking…/);
    assert.doesNotMatch(text(), /No update available/);

    await pass(1);
    assert.match(text(), /No update available on 0\.19\.0/);
    assert.match(text(), /Last checked: today, /);
    assert.match(text(), /Check Now/);
    assert.equal(spinners, 0);
    const bottom = shown.get('toast-host-bottom');
    assert.ok(bottom, 'the notice is at the bottom');
    assert.ok(Reflect.get(bottom, 'style')?.[1].bottom < 40, 'the modal outlet draws it');

    await press('toast-success');
    assert.doesNotMatch(text(), /No update available/);

    await press('app-update-check-button');
    await settle();
    assert.match(text(), /No update available/);
    await pass(3000);
    assert.doesNotMatch(text(), /No update available/, 'it hides itself');
  }));

test('the button waits for the store check too', () =>
  withCard(async () => {
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    releaseTags = async () => {
      await waiting;
      return release('0.19.0')();
    };
    await press('app-update-check-button');
    await settle();
    assert.match(text(), /Checking…/);
    await act(async () => {
      answer();
      await flush();
    });
    assert.match(text(), /No update available on 0\.19\.0/);
  }));

test('a newer store version is named and offered', () =>
  withCard(async () => {
    releaseTags = release('0.20.0');
    await press('app-update-check-button');
    await settle();
    assert.match(text(), /Farmslot 0\.20\.0 available in store/);
    assert.ok(shown.has('app-update-open-store-button'));
  }));

test('a downloaded OTA update asks for a restart', () =>
  withCard(async () => {
    checkForUpdate = async () => ({ isAvailable: true });
    await press('app-update-check-button');
    await settle();
    assert.match(text(), /Update ready - tap Restart/);
  }));

test('a tap during a silent OTA check waits for it and still answers', async () => {
  const { useAppUpdatesStore } = await import('../store/app-updates');
  await withCard(async () => {
    const tapped = shown.get('app-update-check-button')?.onPress;
    assert.ok(tapped);
    let checks = 0;
    checkForUpdate = async () => {
      checks += 1;
      return { isAvailable: true };
    };
    await act(async () => {
      // The poll starts after the button rendered enabled and before the tap lands.
      useAppUpdatesStore.getState().setInFlightCheck(true);
      tapped();
      await flush();
    });
    await settle();
    assert.equal(checks, 0);
    assert.match(text(), /Checking…/);
    assert.equal(shown.has('toast-host-bottom'), false);
    await act(async () => {
      useAppUpdatesStore.getState().setInFlightCheck(false);
      await flush();
    });
    assert.equal(checks, 1);
    assert.match(text(), /Update ready - tap Restart/);
  });
});

test('an offered update that is already installed counts as up to date', async () => {
  const { useAppUpdatesStore } = await import('../store/app-updates');
  await withCard(async () => {
    checkForUpdate = async () => ({ isAvailable: true });
    fetchedUpdate = { isNew: false };
    await press('app-update-check-button');
    await settle();
    assert.match(text(), /No update available on 0\.19\.0/);
    assert.equal(useAppUpdatesStore.getState().checkedUpToDate, true);
  });
});

for (const [name, fail] of [
  ['OTA', () => (checkForUpdate = () => Promise.reject(new Error('offline')))],
  ['store', () => (releaseTags = () => Promise.reject(new Error('offline')))],
] as const) {
  test(`a failed ${name} check says so`, () =>
    withCard(async () => {
      fail();
      await press('app-update-check-button');
      await settle();
      assert.match(text(), /Could not check for updates/);
      assert.doesNotMatch(text(), /No update available/);
      assert.match(text(), /Check Now/);
    }));
}

test('the Settings hero shows the same check, above the tab bar', async () => {
  const { SettingsHeroCard } = await import('../features/settings/SettingsHeroCard');
  const { useCompanionUpdates } = await import('../hooks/useNativeUpdate');
  const noop = () => undefined;
  function Hero() {
    const { status, checkedUpToDate, checkNow } = useCompanionUpdates();
    return React.createElement(SettingsHeroCard, {
      heroStatus: { label: 'Connected', tone: 'ok', pulsing: false, subtitle: '' },
      gatewayName: 'gateway',
      gatewayUrl: '',
      versionLabel: 'v0.19.0',
      accentColor: '#fff',
      hasWhatsNew: false,
      onOpenWhatsNew: noop,
      updateStatus: status,
      updateCheckedUpToDate: checkedUpToDate,
      onCheckUpdate: () => void checkNow(),
      highlightConnectionSetup: false,
      onPrimaryAction: noop,
      primaryActionLabel: 'Switch Gateway',
      signedOut: true,
      signOutDisabled: false,
      onSignOut: noop,
    });
  }
  await withApp(Hero, { modal: false }, async () => {
    await press('settings-hero-check-update');
    assert.match(text(), /Checking…/);
    assert.equal(spinners, 1);
    await settle();
    assert.match(text(), /No update available on 0\.19\.0/);
    assert.match(text(), /Up to date/);
    const bottom = shown.get('toast-host-bottom');
    assert.ok(bottom);
    assert.ok(Reflect.get(bottom, 'style')?.[1].bottom > 100, 'clear of the tab bar and banner');
  });
});
