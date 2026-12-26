// Home as a phone runs it, for tests: the real screen, controllers and stores over a gateway and a
// resource cache held by the test. Only native UI and the network are stand-ins.
import assert from 'node:assert/strict';
import { mock } from 'node:test';

import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { create } from 'zustand';

import {
  createViewStateContext,
  type FleetSummary,
  type MachineHealth,
  Methods,
  type NativeSessionInfo,
  type PendingDecision,
  resolveOperatorPrefs,
  type RunListRow,
  type SlotStatus,
  type ViewStateField,
} from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import { bottomSheetStub } from '../../components/bottom-sheet.fixtures';
import {
  collapsibleHeaderScrollStub,
  collapsibleHeaderStub,
} from '../../components/collapsible-header.fixtures';
import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { settle, waitFor } from '../../components/wait-for.fixtures';
import { testFeedback } from '../../lib/feedback.fixtures';

import { AT, OWNER_ID, WALLET } from './home-data.fixtures';

export interface Control {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  editable?: boolean;
  value?: string;
  placeholder?: string;
  onPress?: () => void;
  onChangeText?: (text: string) => void;
}

/** The latest props of each named control on screen. */
const controls = new Map<string, Control>();
function Box(props: Control) {
  const { testID } = props;
  React.useLayoutEffect(() => {
    if (!testID) return undefined;
    controls.set(testID, props);
    return () => void controls.delete(testID);
  });
  return React.createElement('div', {}, props.children);
}
const Nothing = () => null;

mock.module('react-native', {
  namedExports: {
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    KeyboardAvoidingView: Box,
    Platform: { OS: 'android', select: (options: { android?: unknown }) => options.android },
    Pressable: Box,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: Box,
    TextInput: Box,
    View: Box,
  },
});
mock.module('react-native-reanimated', { defaultExport: { ScrollView: Box } });
const storage = new Map<string, string>();
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => void storage.set(key, value),
    removeItem: async (key: string) => void storage.delete(key),
  },
});
const copied: string[] = [];
mock.module('expo-clipboard', {
  namedExports: { setStringAsync: async (text: string) => copied.push(text) > 0 },
});
mock.module('../../components/CollapsibleHeader', { namedExports: collapsibleHeaderStub(Box) });
mock.module('../../components/use-collapsible-header-scroll', {
  namedExports: collapsibleHeaderScrollStub(),
});
mock.module('../../components/HeaderFilterButton', {
  namedExports: { HeaderFilterButton: Nothing },
});
mock.module('../../components/ResourceReadStatus', {
  namedExports: {
    // Names each read that failed; a press retries them all.
    ResourceReadStatus: (props: {
      observations: { observation: ResourceQueryState; label: string }[];
      onRetry: () => void;
    }) => {
      const failed = props.observations.filter(({ observation }) => observation.error);
      return failed.length
        ? React.createElement(
            Box,
            { testID: 'read-status', onPress: props.onRetry },
            `Failed: ${failed.map(({ label }) => label).join(', ')}`,
          )
        : null;
    },
  },
});
mock.module('../../components/BottomSheet', { namedExports: bottomSheetStub(Box) });
mock.module('../../hooks/useShownMarker', { namedExports: { useShownMarker: () => {} } });
mock.module('../quick-actions/use-quick-action-composer-inset', {
  namedExports: { useQuickActionComposerInset: () => () => {} },
});
mock.module('../workers/components/ObservableWorkStrip', {
  namedExports: { ObservableWorkStrip: Nothing },
});
mock.module('../native-conversation/components/NativeWorkInspectorSheet', {
  namedExports: {
    NativeWorkInspectorSheet: (props: {
      visible: boolean;
      work: { title: string };
      tab: string;
      onTab: (tab: string) => void;
      onClose: () => void;
      onOpenChat?: () => void;
    }) =>
      props.visible
        ? React.createElement(
            Box,
            { testID: 'inspector', onPress: props.onClose },
            React.createElement(
              Box,
              { testID: 'inspector-git', onPress: () => props.onTab('git') },
              `${props.work.title} / ${props.tab}`,
            ),
            React.createElement(Box, { testID: 'inspector-open-chat', onPress: props.onOpenChat }),
          )
        : null,
  },
});

/** The chat the New Chat sheet makes; `undefined` as when its node refuses. */
let created: NativeSessionInfo | undefined;
let creating = false;
mock.module('../native-conversation/use-native-session-setup', {
  namedExports: {
    useNativeSessionSetup: () => ({
      viewModel: { creating, error: created ? '' : 'The node refused.' },
      actions: { create: async () => created },
    }),
  },
});
mock.module('../native-conversation/components/NativeSessionSetup', {
  namedExports: {
    NativeSessionSetup: (props: {
      initialPrompt: string;
      onCreate: (prompt: string, options: { observableWork: boolean }) => void;
    }) =>
      React.createElement(Box, {
        testID: 'setup-create',
        value: props.initialPrompt,
        onPress: () => props.onCreate(props.initialPrompt, { observableWork: false }),
      }),
  },
});

let focused = true;
/** Whether Home is the tab on screen, to the hooks that pause a hidden one. */
let shown = true;
const visited: unknown[] = [];
mock.module('expo-router', {
  namedExports: {
    useNavigation: () => ({ isFocused: () => focused }),
    useRouter: () => ({ push: (href: unknown) => visited.push(href) }),
  },
});
mock.module('../../lib/safe-navigation-focus', {
  namedExports: { useSafeIsFocused: () => shown, useSafeFocusEffect: () => {} },
});

let params = new URLSearchParams();
const paramListeners = new Set<() => void>();
const view = createViewStateContext({
  read: () => params,
  write(next) {
    params = next;
    for (const listener of paramListeners) listener();
  },
  subscribe(listener) {
    paramListeners.add(listener);
    return () => paramListeners.delete(listener);
  },
});
mock.module('../../components/view-state', {
  namedExports: {
    useViewChoice<T>(field: ViewStateField<T>) {
      React.useSyncExternalStore(
        (listener) => view.subscribe(listener),
        () => params.toString(),
      );
      return [view.get(field), (next: T) => view.set(field, next)];
    },
    useViewUpdate: () => (change: (target: typeof view) => void) => change(view),
  },
});
mock.module('../../lib/feedback', { namedExports: testFeedback().module });

/** What the gateway answers, by method. A thrown error is its refusal. */
type Answer = (params: Record<string, unknown>) => unknown;
const answers = new Map<string, Answer>();
const requests: { method: string; params: Record<string, unknown> }[] = [];
const subscriptions = new Map<string, Set<(payload: unknown) => void>>();
const principal = {
  id: OWNER_ID,
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
const client = {
  gatewayUrl: 'ws://farm.test',
  connectionState: 'connected',
  connectionGeneration: 1,
  workspaceAccess: 'farm',
  authenticatedPrincipal: principal,
  authenticatedConnection: { capabilities: { operatorPrefs: 1 } },
  async request(method: string, sent: Record<string, unknown> = {}) {
    requests.push({ method, params: sent });
    const answer = answers.get(method);
    if (!answer) throw new Error(`No answer for ${method}`);
    return answer(sent);
  },
  subscribe(event: string, listener: (payload: unknown) => void) {
    const set = subscriptions.get(event) ?? new Set();
    subscriptions.set(event, set.add(listener));
    return () => set.delete(listener);
  },
  onConnectionChange: () => () => {},
};
const connection = create(() => ({
  client,
  status: 'connected',
  principalId: principal.id,
  activeProfileId: 'one',
  authorityEpoch: 1,
  workspaceAccess: 'farm',
  signedOut: false,
}));
mock.module('../../store/connection', { namedExports: { useConnectionStore: connection } });
mock.module('../../store/held-connection', {
  namedExports: { useHeldConnection: () => true, heldConnectionCurrent: () => true },
});

/** The shared cache over that gateway: every read goes out, and its last answer stays. */
let farm = 'farm-one';
let chatOwner: string | undefined = OWNER_ID;
const LOADING: ResourceQueryState = { status: 'loading' };
const states = new Map<string, ResourceQueryState>();
const observers = new Map<string, Set<() => void>>();
const cacheListeners = new Set<() => void>();
async function read(query: ResourceQuery<unknown>) {
  let state: ResourceQueryState;
  try {
    const data = await client.request(query.method, query.params as Record<string, unknown>);
    state = { status: 'ready', data, observedAt: Date.now() };
  } catch (error) {
    state = {
      status: 'error',
      error: Object.assign(error instanceof Error ? error : new Error(String(error)), {
        code: String(Object(error).code ?? 'TEST'),
      }),
      data: states.get(query.id)?.data,
    };
  }
  states.set(query.id, state);
  for (const listener of observers.get(query.id) ?? []) listener();
  return state;
}
const cache = {
  observe(query: ResourceQuery<unknown>, listener: () => void) {
    const set = observers.get(query.id) ?? new Set();
    observers.set(query.id, set.add(listener));
    if (!states.has(query.id) && answers.has(query.method)) void read(query);
    return () => set.delete(listener);
  },
  read: (query: ResourceQuery<unknown>) => states.get(query.id) ?? LOADING,
  retry: read,
};
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceNativeOwnerId: () => chatOwner,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceWorkspaceKey: () => farm,
    subscribeResourceCache(listener: () => void) {
      cacheListeners.add(listener);
      return () => cacheListeners.delete(listener);
    },
  },
});
mock.module('../../lib/run-collections', {
  namedExports: {
    assertNativeDecisionReady: () => {},
    retryNativeDecisions: async () => undefined,
    retryNativeRuns: async () => undefined,
  },
});

/** What the app's own collections hold: they fill these stores outside any screen. */
export async function seed({
  slots = [],
  machines = [],
  runs = [],
  decisions = [],
}: {
  slots?: SlotStatus[];
  machines?: MachineHealth[];
  runs?: RunListRow[];
  decisions?: PendingDecision[];
}): Promise<void> {
  const [{ useFleetStore }, { useRunStore }, { useDecisionStore }] = await Promise.all([
    import('../../store/fleet'),
    import('../../store/runs'),
    import('../../store/decisions'),
  ]);
  const summary: FleetSummary = {
    total: slots.length,
    ready: slots.length,
    busy: 0,
    held: 0,
    manual: 0,
    disabled: 0,
    blocked: 0,
    warmCount: 0,
  };
  const observedAt = Date.now();
  await act(async () => {
    useFleetStore.setState({ fleet: { checkedAt: AT, slots, machines, summary } });
    useRunStore.setState({
      runs,
      observation: { status: 'ready', data: { runs, totalCount: runs.length }, observedAt },
    });
    useDecisionStore.setState({
      decisions,
      observation: { status: 'ready', data: { decisions }, observedAt },
    });
  });
}

let render = () => {};
/** Mounts Home on a farm with one ticket project and answers for every list it reads. */
export async function mountHome(setUp?: () => void) {
  controls.clear();
  states.clear();
  answers.clear();
  observers.clear();
  requests.length = 0;
  visited.length = 0;
  copied.length = 0;
  params = new URLSearchParams();
  focused = true;
  shown = true;
  chatOwner = OWNER_ID;
  creating = false;
  created = undefined;
  farm = `farm-${Math.random()}`;
  let prefs = resolveOperatorPrefs(undefined);
  const record = () => ({
    principalId: principal.id,
    principalGeneration: 0,
    preferences: prefs,
    configured: [],
  });
  answer(Methods.OPERATOR_PREFS_GET, record);
  answer(Methods.OPERATOR_PREFS_SET, (change) => {
    prefs = resolveOperatorPrefs({ ...prefs, ...Object(change.preferences) });
    return record();
  });
  answer(Methods.CONFIG_PROJECTS, () => ({ projects: [WALLET] }));
  answer(Methods.NATIVE_SESSION_LIST, () => ({ sessions: [] }));
  answer(Methods.ROADMAP_LIST, () => ({ items: [] }));
  answer(Methods.COPILOT_STATUS, () => ({ session: null }));
  setUp?.();
  const [{ ProgressHomeScreen }, { useFeatureFlagsStore }] = await Promise.all([
    import('./ProgressHomeScreen'),
    import('../../store/feature-flags'),
  ]);
  useFeatureFlagsStore.setState(({ flags }) => ({ flags: { ...flags, copilot: true } }));
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  render = () => root.render(React.createElement(ProgressHomeScreen));
  await act(async () => render());
  await settle();
  return {
    text: () => dom.container.textContent ?? '',
    unmount() {
      act(() => root.unmount());
      dom.restore();
    },
  };
}

export function answer(method: string, reply: Answer): void {
  answers.set(method, reply);
}
/** An answer kept from an earlier connection, which the gateway has not confirmed yet. */
export function saved<T>(query: ResourceQuery<T>, data: T): void {
  states.set(query.id, { status: 'stale', data, observedAt: 1 });
}
export const sent = (method: string) =>
  requests.filter((request) => request.method === method).map((request) => request.params);
export const has = (id: string) => controls.has(id);
export function control(id: string): Control {
  const found = controls.get(id);
  assert.ok(found, `${id} is on screen; there are ${[...controls.keys()].join(', ')}`);
  return found;
}
/** Presses as a finger would: a disabled control does nothing, and here that fails the test. */
export async function press(id: string): Promise<void> {
  const { disabled, onPress } = control(id);
  assert.ok(!disabled && onPress, `${id} can be pressed`);
  await act(async () => void onPress());
  await settle();
}
export async function type(text: string): Promise<void> {
  const { editable, onChangeText } = control('home-bar-input');
  assert.ok(editable !== false && onChangeText, 'the command bar takes text');
  await act(async () => onChangeText(text));
}
export const barText = () => control('home-bar-input').value;
export { copied, settle, storage, visited, waitFor };
export const viewParams = () => params.toString();
/** An account that may not own chats. */
export const ownNoChats = () => void (chatOwner = undefined);
export const leaveHome = () => void (focused = false);
/** Another tab covers Home, and Home renders once more as it does on blur. */
export async function coverHome(): Promise<void> {
  shown = false;
  await act(async () => render());
}
/** How many readers a query still has. */
export const readers = (query: ResourceQuery<unknown>) => observers.get(query.id)?.size ?? 0;
export const nextChat = (session: NativeSessionInfo | undefined) => void (created = session);
export const holdCreation = (held: boolean) => void (creating = held);
export async function switchFarm(name: string): Promise<string> {
  const left = farm;
  farm = name;
  await act(async () => cacheListeners.forEach((listener) => listener()));
  await settle();
  return left;
}
