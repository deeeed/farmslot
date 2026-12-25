/**
 * Runs the real Expo Router, in its native build, under Node. Only the packages that need a device
 * are stubbed, so stacks, tabs, guards and Back behave as they do in the app. Import this before
 * anything that imports `expo-router`.
 */
import { existsSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import React, { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../components/minimal-dom.fixtures';

process.env.NODE_ENV ??= 'test';
process.env.EXPO_OS = 'ios';
process.env.EXPO_ROUTER_IMPORT_MODE = 'sync';
Object.assign(globalThis, {
  __DEV__: false,
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
  cancelAnimationFrame: clearTimeout,
});
// Expo Router picks its effect timing by this, as it does on a device.
Object.defineProperty(globalThis, 'navigator', { value: { product: 'ReactNative' } });

// Metro prefers `x.native.js`; Node needs telling. Metro also turns an image import into an id.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (!/\/expo-router\/build\/.*(?<!\.native)\.js$/.test(resolved.url)) return resolved;
    const url = resolved.url.replace(/\.js$/, '.native.js');
    return url.startsWith('file:') && existsSync(fileURLToPath(url))
      ? { ...resolved, url }
      : resolved;
  },
});
createRequire(import.meta.url).extensions['.png'] = (module) => {
  module.exports = 1;
};

const Empty = () => null;
const Box = ({ children }: { children?: ReactNode }) =>
  React.createElement(React.Fragment, null, children);
/** A native style callback has no value here, so only plain children are shown. */
const Touchable = ({ children }: { children?: unknown }) =>
  React.isValidElement(children) ? children : null;
const subscription = () => ({ remove() {} });
const animation = () => ({ start() {}, stop() {} });
class AnimatedValue {
  setValue() {}
  stopAnimation() {}
  addListener() {
    return '';
  }
  removeListener() {}
  interpolate() {
    return this;
  }
}
const Platform = {
  OS: 'ios',
  select: (choices: Record<string, unknown>) => choices.ios ?? choices.native ?? choices.default,
};
const frame = { x: 0, y: 0, width: 390, height: 844 };
const insets = { top: 0, left: 0, right: 0, bottom: 0 };

mock.module('react-native', {
  namedExports: {
    Platform,
    View: Box,
    Text: Box,
    ScrollView: Box,
    Pressable: Touchable,
    TouchableOpacity: Touchable,
    Image: Empty,
    TextInput: Empty,
    ActivityIndicator: Empty,
    StatusBar: Empty,
    StyleSheet: {
      create: <T>(styles: T) => styles,
      flatten: (style: unknown) => Object.assign({}, ...[style].flat(9).filter(Boolean)),
      hairlineWidth: 1,
      absoluteFill: {},
    },
    Animated: {
      View: Box,
      Text: Box,
      Image: Empty,
      Value: AnimatedValue,
      createAnimatedComponent: <T>(component: T) => component,
      timing: animation,
      spring: animation,
      parallel: animation,
      event: () => () => undefined,
      add: () => new AnimatedValue(),
      multiply: () => new AnimatedValue(),
    },
    Easing: { bezier: Empty, inOut: Empty, in: Empty, out: Empty, poly: Empty },
    Appearance: { getColorScheme: () => 'dark' },
    AppState: { addEventListener: subscription, currentState: 'active' },
    BackHandler: { addEventListener: subscription },
    Dimensions: { get: () => frame, addEventListener: subscription },
    I18nManager: { getConstants: () => ({ isRTL: false }) },
    Keyboard: { addListener: subscription, dismiss() {} },
    Linking: { getInitialURL: async () => null, addEventListener: subscription },
    NativeComponentRegistry: { get: () => Box },
    PixelRatio: { get: () => 2 },
    PlatformColor: String,
    UIManager: {},
    useAnimatedValue: () => new AnimatedValue(),
    useColorScheme: () => 'dark',
    useWindowDimensions: () => frame,
  },
});
mock.module('react-native/Libraries/Components/View/ReactNativeStyleAttributes', {
  defaultExport: {},
});
mock.module('react-native-safe-area-context', {
  namedExports: {
    SafeAreaProvider: Box,
    SafeAreaView: Box,
    SafeAreaInsetsContext: React.createContext(insets),
    SafeAreaFrameContext: React.createContext(frame),
    initialWindowMetrics: null,
    useSafeAreaInsets: () => insets,
    useSafeAreaFrame: () => frame,
  },
});
mock.module('react-native-screens', {
  namedExports: {
    Screen: Box,
    ScreenContainer: Box,
    ScreenFooter: Empty,
    ScreenStack: Box,
    ScreenStackItem: Box,
    ScreenStackHeaderBackButtonImage: Empty,
    ScreenStackHeaderCenterView: Box,
    ScreenStackHeaderLeftView: Box,
    ScreenStackHeaderRightView: Box,
    ScreenStackHeaderSearchBarView: Empty,
    SearchBar: Empty,
    Tabs: {},
    compatibilityFlags: {},
    enableFreeze() {},
    featureFlags: { experiment: {}, stable: {} },
    isSearchBarAvailableForCurrentPlatform: false,
  },
});
mock.module('react-native-drawer-layout', { namedExports: { Drawer: Box } });
mock.module('expo-router/build/optional-libraries/react-native-screens', { namedExports: {} });
mock.module('expo-linking', {
  namedExports: {
    addEventListener: subscription,
    collectManifestSchemes: () => [],
    createURL: String,
    getInitialURL: async () => null,
    getLinkingURL: () => null,
    openURL() {},
    resolveScheme: () => 'farmslot',
    unwrapDevLaunchURL: String,
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: {} } });
mock.module('expo', {
  namedExports: {
    Platform,
    isRunningInExpoGo: () => false,
    requireNativeModule: () => ({}),
    requireNativeView: () => Empty,
    requireOptionalNativeModule: () => null,
  },
});
mock.module('expo/dom', { namedExports: { IS_DOM: false } });
mock.module('expo/dom/global', {
  namedExports: { addGlobalDomEventListener: () => () => undefined },
});
mock.module('expo/fetch', { namedExports: { fetch() {} } });
mock.module('expo/internal/bundle-origin', { namedExports: {} });
mock.module('expo-status-bar', {
  namedExports: { StatusBar: Empty, useVerticalBarEdgeIOS: () => undefined },
});
mock.module('expo-glass-effect', {
  namedExports: { GlassView: Box, isLiquidGlassAvailable: () => false },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: Empty } });

type RouteModules = Record<string, { default: ComponentType }>;
interface RouteState {
  index?: number;
  routes: readonly { name: string; params?: object; state?: RouteState }[];
}

/** Mounts a route tree at a URL and drives it as the app does; `stack` lists the root screens. */
export async function mountRouter(modules: RouteModules, url: string) {
  const { router } = await import('expo-router');
  const { ExpoRoot } = await import('expo-router/build/ExpoRoot');
  const { navigationRef } = await import('expo-router/build/global-state/navigationRef');
  const context = Object.assign((id: string) => modules[id], {
    keys: () => Object.keys(modules),
    resolve: (id: string) => id,
    id: 'app',
  });
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const render = () =>
    act(async () => root.render(React.createElement(ExpoRoot, { context, location: url })));
  await render();
  const focused = (state: RouteState) => state.routes[state.index ?? state.routes.length - 1];
  const describe = ({ name, params, state }: RouteState['routes'][number]): string => {
    if (name === '(tabs)' && state) {
      const tab = focused(state);
      const query = new URLSearchParams(Object.entries(tab.params ?? {})).toString();
      return `tab:${tab.name}${query && `?${query}`}`;
    }
    const session = params && 'sessionId' in params ? `:${String(params.sessionId)}` : '';
    return `${name.replace(/^workspace\/(\w+)\/.*/, '$1')}${session}`;
  };
  return {
    router,
    render,
    stack: () => {
      const state: RouteState | undefined = navigationRef.getRootState().routes[0].state;
      return state?.routes.slice(0, (state.index ?? 0) + 1).map(describe) ?? [];
    },
    go: (step: () => void) => act(async () => step()),
    async unmount() {
      await act(async () => root.unmount());
      dom.restore();
    },
  };
}
