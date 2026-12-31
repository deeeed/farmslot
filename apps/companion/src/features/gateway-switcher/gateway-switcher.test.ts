import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import type { GatewayProfile } from '../../lib/gateway-profiles';

import { currentGatewayName, isCurrentGateway } from './gateway-switcher-model';

// The device modules only; the connection store, its profiles and the farm stores are the real ones.
const asyncStore = new Map<string, string>();
const secureStore = new Map<string, string>();
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => asyncStore.get(key) ?? null,
    setItem: async (key: string, value: string) => void asyncStore.set(key, value),
    removeItem: async (key: string) => void asyncStore.delete(key),
    multiSet: async (entries: Array<[string, string]>) => {
      for (const [key, value] of entries) asyncStore.set(key, value);
    },
  },
});
mock.module('expo-network', {
  namedExports: { addNetworkStateListener: () => ({ remove: () => undefined }) },
});
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: { extra: {} } } });
mock.module('expo-secure-store', {
  namedExports: {
    getItemAsync: async (key: string) => secureStore.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => void secureStore.set(key, value),
    deleteItemAsync: async (key: string) => void secureStore.delete(key),
  },
});
mock.module('../../lib/notifications', {
  namedExports: { notifyRunCompleted: async () => undefined, notifyViolation: () => undefined },
});

// Opens the native database, and only the pill's status label reads it.
mock.module('../../lib/use-workspace-render-access', {
  namedExports: { useWorkspaceRenderAccess: () => 'farm' },
});
Object.assign(globalThis, { __DEV__: false, IS_REACT_ACT_ENVIRONMENT: true });

const profile = (id: string): GatewayProfile => ({
  id,
  name: id,
  url: `wss://${id}.example/ws`,
  kind: 'remote',
  authMode: 'token',
  secretStorageKey: `secret-${id}`,
});

test('the pill names the profile, a manual address by its host, and nothing as such', () => {
  assert.equal(currentGatewayName({ name: 'mini demo' }, 'wss://mini.example/ws'), 'mini demo');
  assert.equal(currentGatewayName(undefined, 'wss://mini.example:7777/ws'), 'mini.example:7777');
  assert.equal(currentGatewayName(undefined, ''), 'No gateway');
});

test('a signed-out gateway stays tappable, since choosing it signs in again', () => {
  assert.equal(isCurrentGateway({ activeProfileId: 'dev', signedOut: false }, 'dev'), true);
  assert.equal(isCurrentGateway({ activeProfileId: 'dev', signedOut: true }, 'dev'), false);
  assert.equal(isCurrentGateway({ activeProfileId: 'dev', signedOut: false }, 'mini'), false);
});

test('switching keeps nothing of the gateway being left, credential included', async () => {
  const { useConnectionStore } = await import('../../store/connection');
  const { useRunStore } = await import('../../store/runs');
  const { useDecisionStore } = await import('../../store/decisions');
  const { useFilterStore } = await import('../../store/filters');
  const dev = profile('dev');
  const mini = profile('mini');
  secureStore.set('secret-dev', 'token-of-dev');
  secureStore.set('secret-mini', 'token-of-mini');
  useConnectionStore.setState({ profiles: [dev, mini] });
  await useConnectionStore.getState().setActiveProfile(dev.id);
  const devHeaders = JSON.stringify(useConnectionStore.getState().activeProfileHttpAuthHeaders);
  assert.match(devHeaders, /token-of-dev/);
  useConnectionStore.setState({
    healthStatus: 'healthy',
    principalId: 'person-on-dev',
    workspaceAccess: 'farm',
  });
  useRunStore.setState({ historyLoaded: true });
  useFilterStore.setState({ filters: { projects: ['only-on-dev'], machines: [] } });
  const decisionsOfDev = useDecisionStore.getState().decisions;

  await useConnectionStore.getState().setActiveProfile(mini.id);

  const state = useConnectionStore.getState();
  assert.equal(state.gatewayUrl, mini.url);
  assert.equal(state.principalId, null);
  assert.equal(state.workspaceAccess, 'none');
  assert.notEqual(state.healthStatus, 'healthy');
  assert.match(JSON.stringify(state.activeProfileHttpAuthHeaders), /token-of-mini/);
  assert.doesNotMatch(JSON.stringify(state.activeProfileHttpAuthHeaders), /token-of-dev/);
  assert.equal(useRunStore.getState().historyLoaded, false);
  assert.deepEqual(useFilterStore.getState().filters, { projects: [], machines: [] });
  assert.notEqual(useDecisionStore.getState().decisions, decisionsOfDev);
  assert.doesNotMatch(JSON.stringify([...asyncStore]), /token-of/);
});

test('closing the sheet drops a switch that is still being checked', async () => {
  // Only the network check is replaced, so the test decides when a gateway answers.
  const answers = new Map<string, () => void>();
  const actual = await import('../../lib/gateway-client');
  mock.module('../../lib/gateway-client', {
    namedExports: {
      ...actual,
      testGatewayConnection: (url: string) =>
        new Promise((resolve) => answers.set(url, () => resolve({ latencyMs: 1 }))),
    },
  });
  mock.module('../../lib/feedback', {
    namedExports: {
      toast: { warn: assert.fail, error: assert.fail, success: () => undefined },
      confirmAction: async () => false,
      showConfirm: () => undefined,
    },
  });
  const { useGatewaySwitcherController } = await import('./use-gateway-switcher-controller');
  const { useConnectionStore } = await import('../../store/connection');
  const [dev, slow, quick] = ['dev', 'slow', 'quick'].map(profile);
  for (const { id } of [dev, slow, quick]) secureStore.set(`secret-${id}`, `token-of-${id}`);
  useConnectionStore.setState({ profiles: [dev, slow, quick], connect: () => undefined });
  await useConnectionStore.getState().setActiveProfile(dev.id);

  const { container, restore } = installMinimalDom();
  const openSheet = async () => {
    let sheet: ReturnType<typeof useGatewaySwitcherController> | undefined;
    const Sheet = () => {
      sheet = useGatewaySwitcherController(true, () => undefined);
      return null;
    };
    const root = createRoot(container);
    await act(async () => root.render(React.createElement(Sheet)));
    assert.ok(sheet);
    return { select: sheet.select, close: () => act(async () => root.unmount()) };
  };
  const answer = async (url: string) => {
    while (!answers.has(url)) await new Promise(setImmediate);
    answers.get(url)?.();
  };
  try {
    const first = await openSheet();
    const abandoned = first.select(slow);
    await first.close();
    const second = await openSheet();
    await act(async () => {
      const chosen = second.select(quick);
      await answer(quick.url);
      await chosen;
    });
    assert.equal(useConnectionStore.getState().activeProfileId, quick.id);
    await answer(slow.url);
    await abandoned;
    assert.equal(useConnectionStore.getState().activeProfileId, quick.id);
    await second.close();
  } finally {
    restore();
  }
});
