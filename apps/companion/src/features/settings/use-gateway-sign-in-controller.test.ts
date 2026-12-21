import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';

import { testFeedback } from '../../lib/feedback.fixtures';

const effects: Array<{ fn: () => void | (() => void); deps: unknown[] | undefined }> = [];
const prevDeps: Array<unknown[] | undefined> = [];
const cleanups: Array<(() => void) | undefined> = [];
const stateValues: unknown[] = [];
const refs: Array<{ current: unknown }> = [];
let stateIndex = 0;
let refIndex = 0;
let effectIndex = 0;

mock.module('react', {
  namedExports: {
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      effects[effectIndex++] = { fn, deps };
    },
    useRef: (current: unknown) => (refs[refIndex++] ??= { current }),
    useState: (initial: unknown) => {
      const idx = stateIndex++;
      if (!(idx in stateValues)) stateValues[idx] = initial;
      return [
        stateValues[idx],
        (next: unknown) => {
          stateValues[idx] =
            typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(stateValues[idx])
              : next;
        },
      ];
    },
  },
});
const feedback = testFeedback();
mock.module('../../lib/feedback', { namedExports: feedback.module });
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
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
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: () => ({
      connect: () => undefined,
      saveProfile: async () => undefined,
      setProfileAuth: async () => undefined,
    }),
  },
});

let controllerModule: typeof import('./use-gateway-sign-in-controller');
test.before(async () => {
  controllerModule = await import('./use-gateway-sign-in-controller');
});

function renderController(
  options: Parameters<typeof controllerModule.useGatewaySignInController>[0],
) {
  stateIndex = 0;
  refIndex = 0;
  effectIndex = 0;
  const result = controllerModule.useGatewaySignInController(options);
  for (let i = 0; i < effectIndex; i += 1) {
    const entry = effects[i]!;
    const prev = prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((dep, idx) => !Object.is(dep, prev[idx]));
    if (changed) {
      cleanups[i]?.();
      const cleanup = entry.fn();
      cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      prevDeps[i] = entry.deps;
    }
  }
  return result;
}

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

test('switching active profiles resets the username input and its visibility flag', () => {
  stateValues.length = 0;
  refs.length = 0;
  effects.length = 0;
  prevDeps.length = 0;
  cleanups.length = 0;

  const setAuthMode = () => undefined;
  const profileA = {
    id: 'gateway-a',
    name: 'Gateway A',
    url: 'wss://a.example/ws',
    kind: 'tailnet' as const,
    authMode: 'token' as const,
  };
  const profileB = {
    id: 'gateway-b',
    name: 'Gateway B',
    url: 'wss://b.example/ws',
    kind: 'tailnet' as const,
    authMode: 'token' as const,
  };

  let controller = renderController({
    activeProfile: profileA,
    profileName: profileA.name,
    urlInput: profileA.url,
    profileKind: profileA.kind,
    authMode: 'token',
    setAuthMode,
  });
  controller.setAuthUsername('alice');
  controller.setAuthUsernameShown(true);
  controller = renderController({
    activeProfile: profileA,
    profileName: profileA.name,
    urlInput: profileA.url,
    profileKind: profileA.kind,
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.authUsername, 'alice');
  assert.equal(controller.authUsernameShown, true);

  // Switch active profile to Gateway B: username and visibility must reset.
  renderController({
    activeProfile: profileB,
    profileName: profileB.name,
    urlInput: profileB.url,
    profileKind: profileB.kind,
    authMode: 'token',
    setAuthMode,
  });
  controller = renderController({
    activeProfile: profileB,
    profileName: profileB.name,
    urlInput: profileB.url,
    profileKind: profileB.kind,
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.authUsername, '');
  assert.equal(controller.authUsernameShown, false);

  // Editing the same profile to point at a different URL also resets username and visibility.
  controller.setAuthUsername('bob');
  controller.setAuthUsernameShown(true);
  const profileBUpdatedUrl = { ...profileB, url: 'wss://b2.example/ws' };
  renderController({
    activeProfile: profileBUpdatedUrl,
    profileName: profileBUpdatedUrl.name,
    urlInput: profileBUpdatedUrl.url,
    profileKind: profileBUpdatedUrl.kind,
    authMode: 'token',
    setAuthMode,
  });
  controller = renderController({
    activeProfile: profileBUpdatedUrl,
    profileName: profileBUpdatedUrl.name,
    urlInput: profileBUpdatedUrl.url,
    profileKind: profileBUpdatedUrl.kind,
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.authUsername, '');
  assert.equal(controller.authUsernameShown, false);
});

test('add-profile sign-in draft is bound to its target URL and cleared on URL edit, profile switch, or pairing import', async () => {
  stateValues.length = 0;
  refs.length = 0;
  effects.length = 0;
  prevDeps.length = 0;
  cleanups.length = 0;
  feedback.toasts.clear();

  // Direct URL-binding guard refuses sending a secret typed for gateway A to gateway B.
  assert.throws(
    () =>
      controllerModule.scopedSignInInputFor(
        'add-profile',
        {
          activeProfile: { secret: '', username: '' },
          addProfile: {
            secret: 'secret for gateway a',
            username: 'alice',
            targetUrl: 'wss://a.example/ws',
          },
        },
        'wss://b.example/ws',
      ),
    /Gateway URL changed/,
  );

  const setAuthMode = () => undefined;
  const profileA = {
    id: 'gateway-a',
    name: 'Gateway A',
    url: 'wss://a.example/ws',
    kind: 'remote' as const,
    authMode: 'token' as const,
  };
  const profileB = {
    id: 'gateway-b',
    name: 'Gateway B',
    url: 'wss://b.example/ws',
    kind: 'remote' as const,
    authMode: 'token' as const,
  };

  let controller = renderController({
    activeProfile: profileA,
    profileName: 'Gateway A',
    urlInput: 'wss://a.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  controller.setAddProfileAuthSecret('owner password for gateway a');
  controller.setAddProfileAuthUsername('owner-a');
  controller.setAddProfileAuthUsernameShown(true);
  controller = renderController({
    activeProfile: profileA,
    profileName: 'Gateway A',
    urlInput: 'wss://a.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.addProfileAuthSecret, 'owner password for gateway a');
  assert.equal(controller.addProfileAuthUsername, 'owner-a');
  assert.equal(controller.addProfileAuthUsernameShown, true);

  // Even before effects flush, submitting after urlInput changed to gateway B refuses to send A's secret.
  stateIndex = 0;
  refIndex = 0;
  effectIndex = 0;
  const preEffectController = controllerModule.useGatewaySignInController({
    activeProfile: profileA,
    profileName: 'Gateway B',
    urlInput: 'wss://b.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  await preEffectController.handleAddProfile();
  assert.ok(
    feedback.toasts
      .getSnapshot()
      .some(
        (entry) =>
          entry.title === 'Sign-in failed' && entry.message?.includes('Gateway URL changed'),
      ),
  );

  // Re-enter secret for gateway A, then switch saved profile to gateway B: draft clears.
  controller = renderController({
    activeProfile: profileA,
    profileName: 'Gateway A',
    urlInput: 'wss://a.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  controller.setAddProfileAuthSecret('owner password for gateway a');
  controller.setAddProfileAuthUsername('owner-a');
  controller.setAddProfileAuthUsernameShown(true);
  renderController({
    activeProfile: profileB,
    profileName: 'Gateway B',
    urlInput: 'wss://b.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  controller = renderController({
    activeProfile: profileB,
    profileName: 'Gateway B',
    urlInput: 'wss://b.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.addProfileAuthSecret, '');
  assert.equal(controller.addProfileAuthUsername, '');
  assert.equal(controller.addProfileAuthUsernameShown, false);

  // Importing a pairing link clears the draft via both URL update and onPaired callback.
  controller.setAddProfileAuthSecret('typed before pairing import');
  controller.setAddProfileAuthUsername('owner-b');
  controller.setAddProfileAuthUsernameShown(true);
  controller = renderController({
    activeProfile: profileB,
    profileName: 'Gateway B',
    urlInput: 'wss://b.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  controller.clearAddProfileDraft();
  controller = renderController({
    activeProfile: profileB,
    profileName: 'Gateway B',
    urlInput: 'wss://b.example/ws',
    profileKind: 'remote',
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.addProfileAuthSecret, '');
  assert.equal(controller.addProfileAuthUsername, '');
  assert.equal(controller.addProfileAuthUsernameShown, false);

  // Verify Settings wires onPaired to clearAddProfileDraft.
  const settingsSource = readFileSync(
    new URL('./use-settings-gateway-controller.ts', import.meta.url),
    'utf8',
  );
  assert.match(settingsSource, /onPaired:\s*clearAddProfileDraft/);
});

test('active-profile sign-in draft stays bound to its original profile and refuses pre-effect submit after profile switch', async () => {
  stateValues.length = 0;
  refs.length = 0;
  effects.length = 0;
  prevDeps.length = 0;
  cleanups.length = 0;
  feedback.toasts.clear();

  const setAuthMode = () => undefined;
  const profileA = {
    id: 'gateway-a',
    name: 'Gateway A',
    url: 'wss://a.example/ws',
    kind: 'remote' as const,
    authMode: 'token' as const,
  };
  const profileB = {
    id: 'gateway-b',
    name: 'Gateway B',
    url: 'wss://b.example/ws',
    kind: 'remote' as const,
    authMode: 'token' as const,
  };

  let controller = renderController({
    activeProfile: profileA,
    profileName: profileA.name,
    urlInput: profileA.url,
    profileKind: profileA.kind,
    authMode: 'token',
    setAuthMode,
  });
  controller.setAuthSecret('password entered for profile a');
  controller.setAuthUsername('owner-a');
  controller = renderController({
    activeProfile: profileA,
    profileName: profileA.name,
    urlInput: profileA.url,
    profileKind: profileA.kind,
    authMode: 'token',
    setAuthMode,
  });
  assert.equal(controller.authSecret, 'password entered for profile a');

  // Switch activeProfile to profileB and invoke handleSaveAuth BEFORE the reset useEffect flushes:
  // the draft was bound to profileA (id + URL), so submit must fail closed without sending it to B.
  stateIndex = 0;
  refIndex = 0;
  effectIndex = 0;
  const preEffectController = controllerModule.useGatewaySignInController({
    activeProfile: profileB,
    profileName: profileB.name,
    urlInput: profileB.url,
    profileKind: profileB.kind,
    authMode: 'token',
    setAuthMode,
  });
  await preEffectController.handleSaveAuth();
  assert.ok(
    feedback.toasts
      .getSnapshot()
      .some(
        (entry) =>
          entry.title === 'Sign-in failed' && entry.message?.includes('Gateway URL changed'),
      ),
    'pre-effect saveAuth after activeProfile switch must reject stale draft instead of sending it to the new profile',
  );
});
