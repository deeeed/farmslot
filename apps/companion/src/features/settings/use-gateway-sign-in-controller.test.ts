import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';

mock.module('react-native', {
  namedExports: {
    Alert: { alert: () => undefined },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => undefined }),
    },
  },
});
mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    multiSet: async () => undefined,
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: { extra: {} } } });
mock.module('expo-network', {
  namedExports: { addNetworkStateListener: () => ({ remove: () => undefined }) },
});
mock.module('expo-secure-store', {
  namedExports: {
    getItemAsync: async () => null,
    setItemAsync: async () => undefined,
    deleteItemAsync: async () => undefined,
  },
});
mock.module('../../lib/notifications', {
  namedExports: {
    notifyRunCompleted: async () => undefined,
    notifyViolation: () => undefined,
  },
});

let controllerModule: typeof import('./use-gateway-sign-in-controller');
test.before(async () => {
  controllerModule = await import('./use-gateway-sign-in-controller');
});

test('active-profile sign-in credentials are never read when adding a new profile URL', () => {
  const state = {
    activeProfile: { secret: 'active-profile-password', username: 'owner-a' },
    addProfile: { secret: '', username: '' },
  };
  assert.deepEqual(controllerModule.scopedSignInInputFor('add-profile', state), {
    secret: '',
    username: '',
  });
  assert.deepEqual(controllerModule.scopedSignInInputFor('active-profile', state), {
    secret: 'active-profile-password',
    username: 'owner-a',
  });

  // Verify the controller routes addProfile through the 'add-profile' scope and saveAuth through 'active-profile'.
  const source = readFileSync(
    new URL('./use-gateway-sign-in-controller.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /signInForProfile\('add-profile',\s*url\)/);
  assert.match(
    source,
    /signInForProfile\('active-profile',\s*activeProfile\.url,\s*activeProfile\)/,
  );
  assert.doesNotMatch(source, /signInForProfile\(url\)/);
});
