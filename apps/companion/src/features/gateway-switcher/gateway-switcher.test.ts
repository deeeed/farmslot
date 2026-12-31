import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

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
