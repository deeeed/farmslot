import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { NativeProfileReference, NativeSessionCatalogResult } from '@farmslot/protocol';

import type { DispatchNativeProfileSelection } from './dispatch-native-profile-model.js';

let mockOwnerId: string | undefined = 'user-1';
let mockWorkspaceKey: string | undefined = 'ws-1';
const cacheListeners = new Set<() => void>();

// The shared profile picker reads through the gateway; dispatch readiness is decided here.
mock.module('../chat/native-profiles.js', { namedExports: {} });
// Offline: the picker then shows this browser's own copy of the preference.
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      authenticatedPrincipal: null,
      onConnectionChange: () => () => undefined,
      subscribe: () => () => undefined,
    },
  },
});
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => mockOwnerId,
    getResourceWorkspaceKey: () => mockWorkspaceKey,
    subscribeResourceCache: (listener: () => void) => {
      cacheListeners.add(listener);
      return () => cacheListeners.delete(listener);
    },
  },
});

const { DispatchNativeProfiles } = await import('./dispatch-native-profiles.js');

/** The private state and lifecycle the test drives. */
interface Picker {
  catalog?: NativeSessionCatalogResult;
  slotId: string;
  project: string;
  runner: string;
  chosenNode: string;
  showAccountProfiles: boolean;
  profile?: NativeProfileReference;
  updated(changed: Map<PropertyKey, unknown>): void;
  connectedCallback(): void;
  disconnectedCallback(): void;
  render(): unknown;
}

const singleNodeCatalog: NativeSessionCatalogResult = {
  runners: [],
  contexts: [
    {
      cwd: '/mini',
      slotId: 'mini-slot',
      project: 'farm',
      label: 'Mini',
      executionNodeId: 'mini',
      supportsProfiles: true,
    },
  ],
};

const multiNodeCatalog: NativeSessionCatalogResult = {
  runners: [],
  contexts: [
    {
      cwd: '/node-a',
      slotId: 'slot-a',
      project: 'farm',
      label: 'Node A',
      executionNodeId: 'node-a',
      supportsProfiles: true,
    },
    {
      cwd: '/node-b',
      slotId: 'slot-b',
      project: 'farm',
      label: 'Node B',
      executionNodeId: 'node-b',
      supportsProfiles: true,
    },
  ],
};

// Built from the prototype so no DOM or render cycle is needed.
function picker(overrides: Partial<Picker> = {}) {
  const selections: DispatchNativeProfileSelection[] = [];
  const view = Object.create(DispatchNativeProfiles.prototype) as Picker;
  Object.assign(view, {
    requestUpdate: () => undefined,
    dispatchEvent: (event: CustomEvent<DispatchNativeProfileSelection>) => {
      selections.push(event.detail);
      return true;
    },
    catalog: singleNodeCatalog,
    slotId: 'mini-slot',
    project: 'farm',
    runner: 'claude',
    refreshVersion: 0,
    disabled: false,
    chosenNode: '',
    showAccountProfiles: false,
    pickerKey: '',
    ...overrides,
  });
  return { view, selections };
}

test('dispatch on the node default account does not wait for the profile list', () => {
  const { view, selections } = picker();
  view.updated(new Map([['runner', '']]));
  assert.equal(selections.at(-1)?.ready, true);
  assert.equal(selections.at(-1)?.executionNodeId, 'mini');
  view.updated(new Map([['refreshVersion', 0]]));
  assert.equal(selections.at(-1)?.ready, true);
  // A refresh still re-checks an explicitly selected profile.
  view.profile = {
    executionNodeId: 'mini',
    runner: 'claude',
    profileId: 'work',
    accountContextId: '957ee253-708e-45c4-bcbc-860df9f9123c',
  };
  view.updated(new Map([['refreshVersion', 1]]));
  assert.equal(selections.at(-1)?.ready, false);
});

test('single-node automatic slot hides worker node picker, mounts native-profiles on effective node, and stays ready', () => {
  const { view, selections } = picker({ catalog: singleNodeCatalog, slotId: '' });
  view.updated(new Map([['catalog', undefined]]));
  assert.equal(selections.at(-1)?.ready, true);
  assert.equal(selections.at(-1)?.executionNodeId, undefined);

  const markup = JSON.stringify(view.render());
  assert.doesNotMatch(markup, /dispatch-native-node/);
  assert.doesNotMatch(markup, /The selected slot sets the worker node/);
  assert.match(markup, /native-profiles/);
  assert.match(markup, /"mini"/);
});

test('multi-node shows worker node picker only under automatic slot selection and hides it when slot-locked', () => {
  // Multi-node + automatic slot: shows Worker node picker.
  const { view: autoView } = picker({ catalog: multiNodeCatalog, slotId: '' });
  autoView.updated(new Map([['catalog', undefined]]));
  const autoMarkup = JSON.stringify(autoView.render());
  assert.match(autoMarkup, /dispatch-native-node/);
  assert.match(autoMarkup, /node-a/);
  assert.match(autoMarkup, /node-b/);

  // Multi-node + locked to explicit slot: hides Worker node picker and slot-lock helper text, keeps native-profiles mounted.
  const { view: lockedView, selections } = picker({
    catalog: multiNodeCatalog,
    slotId: 'slot-a',
  });
  lockedView.updated(new Map([['slotId', '']]));
  assert.equal(selections.at(-1)?.ready, true);
  assert.equal(selections.at(-1)?.executionNodeId, 'node-a');
  const lockedMarkup = JSON.stringify(lockedView.render());
  assert.doesNotMatch(lockedMarkup, /dispatch-native-node/);
  assert.doesNotMatch(lockedMarkup, /The selected slot sets the worker node/);
  assert.match(lockedMarkup, /native-profiles/);
});

test('invalid chosen node or unavailable profile error reveals worker node picker for recovery', () => {
  const { view } = picker({
    catalog: singleNodeCatalog,
    slotId: '',
    chosenNode: 'retired-node',
  });
  const markup = JSON.stringify(view.render());
  assert.match(markup, /dispatch-native-node/);
  assert.match(markup, /retired-node/);

  // Profile error on an unsupported slot also reveals the picker and alert.
  const unsupportedCatalog: NativeSessionCatalogResult = {
    runners: [],
    contexts: [
      {
        cwd: '/mini',
        slotId: 'mini-slot',
        project: 'farm',
        label: 'Mini',
        executionNodeId: 'mini',
        supportsProfiles: false,
      },
    ],
  };
  const { view: errored } = picker({
    catalog: unsupportedCatalog,
    slotId: 'mini-slot',
    profile: {
      executionNodeId: 'mini',
      runner: 'claude',
      profileId: 'work',
      accountContextId: 'ctx-1',
    },
  });
  const erroredMarkup = JSON.stringify(errored.render());
  assert.match(erroredMarkup, /dispatch-native-node/);
  assert.match(erroredMarkup, /The selected profile is unavailable/);
});

test('dispatch-native-profiles follows the synced account profile preference until it disconnects', () => {
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(cb);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.get(type)?.delete(cb);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const cb of listeners.get(event.type) ?? []) cb(event);
        return true;
      },
    },
  });
  try {
    const el = new DispatchNativeProfiles();
    el.requestUpdate = () => {};
    Object.defineProperty(el, 'createRenderRoot', { value: () => el });
    Object.defineProperty(el, 'performUpdate', { value: () => {} });
    el.catalog = singleNodeCatalog;
    el.slotId = 'mini-slot';
    el.project = 'farm';
    el.runner = 'claude';
    el.connectedCallback();
    assert.equal((el as unknown as Picker).showAccountProfiles, false);

    // Another tab wrote the gateway's record to this browser's copy.
    store.set(
      'farmslot:operator-prefs:ws-1',
      JSON.stringify({ synced: true, preferences: { 'ui.showAccountProfiles': true } }),
    );
    const otherTab = { type: 'storage', key: 'farmslot:operator-prefs:ws-1' };
    for (const listener of listeners.get('storage') ?? []) listener(otherTab);
    assert.equal((el as unknown as Picker).showAccountProfiles, true);
    assert.equal(listeners.get('storage')?.size, 1);

    el.disconnectedCallback();
    assert.equal(listeners.get('storage')?.size, 0);
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
