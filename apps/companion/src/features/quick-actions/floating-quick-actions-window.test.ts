/**
 * On iOS the floating button lives in a FullWindowOverlay, which has no view controller above it. A
 * sheet's `<Modal>` mounted in there is never presented and its invisible host freezes the app, so
 * only the button may be inside. React Native is module-mocked; the real component is pressed.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act, type ReactNode, useContext, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  pointerEvents?: string;
  onPress?: () => void;
  onClose?: () => void;
}
const InWindowOverlay = React.createContext(false);
const Touchable = React.createContext(true);
/** Mounted elements by testID: whether each is inside the window overlay, and takes touches. */
const shown = new Map<string, PrimitiveProps & { inOverlay: boolean; touchable: boolean }>();
function Primitive({ children, ...rest }: PrimitiveProps) {
  const inOverlay = useContext(InWindowOverlay);
  const touchable = useContext(Touchable) && rest.pointerEvents !== 'none';
  const { testID } = rest;
  useLayoutEffect(() => {
    if (!testID) return;
    shown.set(testID, { ...rest, inOverlay, touchable });
    return () => void shown.delete(testID);
  });
  return React.createElement(Touchable.Provider, { value: touchable }, children);
}
const overlayModality: unknown[] = [];
function FullWindowOverlay(props: {
  children?: ReactNode;
  unstable_accessibilityContainerViewIsModal?: boolean;
}) {
  overlayModality.push(props.unstable_accessibilityContainerViewIsModal);
  return React.createElement(InWindowOverlay.Provider, { value: true }, props.children);
}
const sheet = (testID: string) => (props: PrimitiveProps) =>
  React.createElement(Primitive, { testID, onClose: props.onClose });
const storeOf =
  (state: object) =>
  (select: (value: object) => unknown): unknown =>
    select(state);

const flags = { copilot: true, copilotOverlay: true };
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    Pressable: Primitive,
    Share: { share: async () => undefined },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  },
});
mock.module('react-native-screens', { namedExports: { FullWindowOverlay } });
mock.module('react-native-gesture-handler', {
  namedExports: { GestureDetector: Primitive, GestureHandlerRootView: Primitive },
});
mock.module('react-native-reanimated', {
  defaultExport: { View: Primitive },
  namedExports: {
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withTiming: (value: unknown) => value,
  },
});
mock.module('@expo/vector-icons', { namedExports: { Ionicons: Primitive } });
mock.module('expo-clipboard', { namedExports: { setStringAsync: async () => undefined } });
mock.module('expo-router', {
  namedExports: {
    useRouter: () => ({ push() {} }),
    usePathname: () => actions.currentRoute.pathname,
  },
});
mock.module('../../components/BottomSheet', {
  namedExports: { useActiveSheetCount: () => 0, useReduceMotionPreference: () => true },
});
mock.module('../../components/GatewayConnectionIndicator', {
  namedExports: { GatewayConnectionIndicator: Primitive },
});
mock.module('../../lib/app-environment', {
  namedExports: { getCompanionEnvironment: () => ({ appScheme: 'farmslot' }) },
});
mock.module('../../lib/feedback', {
  namedExports: { showConfirm: () => undefined, toast: { warn: () => undefined } },
});
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: storeOf({ activeProfileId: null, profiles: [], workspaceAccess: 'farm' }),
  },
});
mock.module('../../store/feature-flags', {
  namedExports: { useFeatureFlagsStore: storeOf({ flags }) },
});
mock.module('../../store/filters', {
  namedExports: { useFilterStore: storeOf({ filters: { projects: [], machines: [] } }) },
});
mock.module('../../store/quick-asks', {
  namedExports: { useQuickAsksStore: storeOf({ config: undefined }) },
});
mock.module('../../store/run-filters', {
  namedExports: { useRunFilterStore: storeOf({ filters: {} }) },
});
mock.module('./CopilotOverlaySheet', {
  namedExports: { CopilotOverlaySheet: sheet('copilot-sheet') },
});
mock.module('./CompactQuickActionsSheet', {
  namedExports: { CompactQuickActionsSheet: sheet('compact-sheet') },
});
const actions = {
  scope: 'farm',
  routeKey: 'home',
  currentRoute: { pathname: '/home', params: {} },
  voiceTarget: null,
  composerInset: null,
  viewSelection: null,
  activeOutlet: null,
  handoffPending: false,
};
mock.module('./QuickActionsProvider', { namedExports: { useQuickActions: () => actions } });
mock.module('./quick-actions-context', { namedExports: { useQuickActions: () => actions } });
mock.module('../../lib/use-workspace-render-access', {
  namedExports: { useWorkspaceRenderAccess: () => 'farm' },
});
mock.module('./use-floating-action-position', {
  namedExports: { useFloatingActionPosition: () => ({ animatedStyle: {}, panGesture: {} }) },
});

async function mountRoot(run: () => Promise<void>) {
  const { QuickActionsRoot } = await import('./QuickActionsRoot');
  const { container, restore } = installMinimalDom();
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(QuickActionsRoot)));
    await run();
  } finally {
    await act(async () => root.unmount());
    restore();
  }
}

for (const [name, copilotOverlay, sheetId] of [
  ['Co-Pilot', true, 'copilot-sheet'],
  ['compact', false, 'compact-sheet'],
] as const) {
  test(`the ${name} sheet opens outside the iOS window overlay that holds the button`, async () => {
    flags.copilotOverlay = copilotOverlay;
    overlayModality.length = 0;
    await mountRoot(async () => {
      const button = shown.get('companion-quick-actions');
      assert.equal(button?.inOverlay, true, 'the button floats above every screen');
      assert.equal(button.touchable, true);
      assert.ok(overlayModality.length > 0);
      assert.ok(
        overlayModality.every((modal) => modal === false),
        'the app behind stays accessible',
      );

      await act(async () => button.onPress?.());
      const opened = shown.get(sheetId);
      assert.equal(opened?.inOverlay, false, 'the sheet needs the app view controller');

      await act(async () => opened.onClose?.());
      assert.equal(shown.has(sheetId), false);
    });
  });
}

test('the button takes no touches over a native form sheet', async () => {
  actions.currentRoute.pathname = '/filters';
  try {
    await mountRoot(async () => {
      assert.equal(shown.get('companion-quick-actions')?.touchable, false);
    });
  } finally {
    actions.currentRoute.pathname = '/home';
  }
});
