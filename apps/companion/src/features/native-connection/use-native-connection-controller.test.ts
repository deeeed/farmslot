import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import { buildGatewayPairingQrPayload } from '@farmslot/protocol';

import { testFeedback } from '../../lib/feedback.fixtures';
import { claimPairing, forgetLastPairing, releasePairing } from '../../lib/gateway-pairing-claim';

const effects: Array<() => void | (() => void)> = [];
const refs: Array<{ current: unknown }> = [];
let refIndex = 0;
let cameraRequests = 0;
const feedback = testFeedback();
const dismissed: string[] = [];
const params: Array<{ payload: string }> = [];
const pairingPayload = JSON.stringify(
  buildGatewayPairingQrPayload(
    {
      url: 'ws://127.0.0.1:7788/ws',
      profileName: 'Pairing fixture',
      code: 'unused-fixture-code',
      expiresAt: '2030-01-01T00:00:00.000Z',
    },
    [{ gatewayUrl: 'ws://127.0.0.1:7788/ws', profileName: 'Pairing fixture' }],
  ),
);
const profile = {
  id: 'existing',
  name: 'Saved gateway',
  kind: 'lan',
  url: 'ws://127.0.0.1:7788/ws',
};
const stateValues: unknown[] = [];
let stateIndex = 0;
let lastError = '';
let saveProfileCalls = 0;
let setActiveProfileCalls = 0;
let saveProfileImpl: (...args: unknown[]) => Promise<void> = async () => {
  saveProfileCalls += 1;
};
let setActiveProfileImpl: (...args: unknown[]) => Promise<void> = async () => {
  setActiveProfileCalls += 1;
};
const connection = {
  client: {},
  initializing: false,
  profiles: [profile],
  status: 'connected',
  workspaceAccess: 'farm',
  gatewayUrl: profile.url,
  connect: () => assert.fail('Cancel cannot reconnect'),
  saveProfile: (...args: unknown[]) => saveProfileImpl(...args),
  setActiveProfile: (...args: unknown[]) => setActiveProfileImpl(...args),
};

mock.module('react', {
  namedExports: {
    useEffect: (effect: () => void | (() => void)) => effects.push(effect),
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
          // state index 5 is `error` in useNativeConnectionController
          if (idx === 5 && typeof stateValues[idx] === 'string') lastError = stateValues[idx];
        },
      ];
    },
  },
});
mock.module('expo-router', {
  namedExports: {
    useRouter: () => ({
      dismissTo: (route: string) => dismissed.push(route),
      setParams: (value: { payload: string }) => params.push(value),
    }),
  },
});
mock.module('expo-camera', {
  namedExports: {
    useCameraPermissions: () => [
      null,
      async () => {
        cameraRequests++;
        return { granted: true };
      },
    ],
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: { extra: {} } } });
mock.module('expo-secure-store', {
  namedExports: {
    getItemAsync: async () => null,
    setItemAsync: () => assert.fail('Cancel cannot set credentials'),
    deleteItemAsync: () => assert.fail('Cancel cannot delete credentials'),
  },
});
mock.module('react-native', { namedExports: { Platform: { OS: 'ios' } } });
mock.module('../../lib/feedback', { namedExports: feedback.module });
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: Object.assign(() => connection, { getState: () => connection }),
  },
});
mock.module('../settings/use-gateway-profile-controller', {
  namedExports: {
    pairingProfileTestState: () => assert.fail('Cancel cannot test addresses'),
    preferredReachablePairingResult: () => assert.fail('Cancel cannot select a pairing address'),
    startImportedPairingProfileTests: () => assert.fail('Cancel cannot test addresses'),
  },
});

let useNativeConnectionController: typeof import('./use-native-connection-controller').useNativeConnectionController;
test.before(async () => {
  ({ useNativeConnectionController } = await import('./use-native-connection-controller'));
});

function renderConnection(pairingLink?: string) {
  effects.length = 0;
  refIndex = 0;
  stateIndex = 0;
  const controller = useNativeConnectionController({ pairingLink });
  effects.forEach((effect) => effect());
  return controller;
}

function cancelPairing() {
  forgetLastPairing();
  refs.length = 0;
  stateValues.length = 0;
  cameraRequests = 0;
  dismissed.length = 0;
  params.length = 0;
  saveProfileImpl = () => assert.fail('Cancel cannot save a profile');
  setActiveProfileImpl = () => assert.fail('Cancel cannot replace the active profile');
  renderConnection(pairingPayload);
  assert.equal(feedback.confirms.getSnapshot()?.title, 'Pair with this gateway?');
  feedback.press('Cancel');
}

test('cancel returns a paired profile to its connected workspace', () => {
  connection.status = 'connected';
  connection.profiles = [profile];
  cancelPairing();
  assert.deepEqual(dismissed, ['/(tabs)/home']);
  assert.deepEqual(params, []);
});

test('cancel clears an unpaired setup link without opening the camera', () => {
  connection.status = 'disconnected';
  connection.profiles = [];
  cancelPairing();
  assert.deepEqual(params, [{ payload: '' }]);

  // The route turns an empty payload into an absent pairing link on the next render.
  renderConnection(params[0]?.payload || undefined);
  assert.deepEqual(dismissed, []);
  assert.equal(cameraRequests, 0);
});

test('opening the screen without a saved gateway leaves the camera off', () => {
  connection.status = 'disconnected';
  connection.profiles = [];
  refs.length = 0;
  stateValues.length = 0;
  cameraRequests = 0;
  renderConnection();
  assert.equal(cameraRequests, 0);
});

test('cancelling a pasted link stays on the screen, and the same link can be pasted again', () => {
  connection.status = 'connected';
  connection.profiles = [profile];
  forgetLastPairing();
  refs.length = 0;
  stateValues.length = 0;
  dismissed.length = 0;
  params.length = 0;
  const controller = renderConnection();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    controller.actions.pairFromPastedLink(pairingPayload);
    assert.equal(feedback.confirms.getSnapshot()?.title, 'Pair with this gateway?');
    feedback.press('Cancel');
  }
  assert.deepEqual(dismissed, []);
  assert.deepEqual(params, []);
});

test('a saved gateway cannot be selected while a pairing runs', async () => {
  refs.length = 0;
  stateValues.length = 0;
  setActiveProfileCalls = 0;
  setActiveProfileImpl = async () => {
    setActiveProfileCalls += 1;
  };
  const controller = renderConnection();
  forgetLastPairing();
  assert.equal(claimPairing('another pairing'), 'claimed');
  await controller.actions.selectProfile(profile.id);
  assert.equal(setActiveProfileCalls, 0);
  releasePairing();
  await controller.actions.selectProfile(profile.id);
  assert.equal(setActiveProfileCalls, 1);
});

test('blank manual save verifies unauthenticated gateway access before saving or activating', async (t) => {
  const originalWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  let authModeReply: 'require-auth' | 'allow-none' = 'require-auth';
  class ProbeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      setImmediate(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as { id: string; method: string };
      setImmediate(() => {
        if (frame.method === 'auth.connect' && authModeReply === 'require-auth') {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: false,
              error: {
                code: 'AUTH_FAILED',
                message: 'Gateway authentication failed: token_missing.',
              },
            }),
          });
        } else if (frame.method === 'auth.connect') {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: {
                ok: true,
                clientKind: 'companion',
                authMode: 'none',
                authenticatedAt: 1,
                capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
              },
            }),
          });
        }
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: ProbeSocket });
  t.after(() => {
    if (originalWs) Object.defineProperty(globalThis, 'WebSocket', originalWs);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  refs.length = 0;
  stateValues.length = 0;
  lastError = '';
  saveProfileCalls = 0;
  setActiveProfileCalls = 0;
  saveProfileImpl = async () => {
    saveProfileCalls += 1;
  };
  setActiveProfileImpl = async () => {
    setActiveProfileCalls += 1;
  };
  connection.profiles = [profile];
  connection.gatewayUrl = 'ws://127.0.0.1:7788/ws';

  // Gateway requires sign-in: blank save must refuse without saving or activating.
  const controller = renderConnection();
  await controller.actions.save();
  assert.equal(saveProfileCalls, 0);
  assert.equal(setActiveProfileCalls, 0);
  assert.match(lastError, /requires sign-in/i);

  // Gateway allows unauthenticated access: blank save persists and activates.
  authModeReply = 'allow-none';
  lastError = '';
  const controllerAllowed = renderConnection();
  await controllerAllowed.actions.save();
  assert.equal(saveProfileCalls, 1);
  assert.equal(setActiveProfileCalls, 1);
  assert.equal(lastError, '');
});

test('manual setup forwards onCommitted so post-write readback failure preserves the committed session', async (t) => {
  const originalWs = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const sessionId = 'd'.repeat(32);
  const accessToken = `fsa_${sessionId}_${'a'.repeat(43)}`;
  const refreshToken = `fsr_${sessionId}_${'r'.repeat(43)}`;
  const now = Date.now();
  const revokedSessionIds: string[] = [];

  class PasswordSignInSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
      setImmediate(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as {
        id: string;
        method: string;
        params?: { sessionId?: string };
      };
      setImmediate(() => {
        if (frame.method === 'auth.session.exchange') {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: {
                accessToken,
                accessExpiresAt: new Date(now + 3600_000).toISOString(),
                refreshToken,
                session: {
                  id: sessionId,
                  principalId: 'owner',
                  principalGeneration: 0,
                  deviceName: 'Mobile Companion',
                  deviceKind: 'companion',
                  createdAt: new Date(now).toISOString(),
                  lastRefreshedAt: new Date(now).toISOString(),
                  refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
                  revokedAt: null,
                },
              },
            }),
          });
        } else if (frame.method === 'auth.connect') {
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: {
                ok: true,
                clientKind: 'companion',
                authMode: 'token',
                authenticatedAt: now,
                principal: {
                  id: 'owner',
                  subjectKind: 'person',
                  displayName: 'Owner',
                  roles: [{ role: 'admin', scope: { kind: 'global' } }],
                },
                capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
              },
            }),
          });
        } else if (frame.method === 'auth.session.revoke') {
          if (frame.params?.sessionId) revokedSessionIds.push(frame.params.sessionId);
          this.onmessage?.({
            data: JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: { session: { id: sessionId, revokedAt: new Date().toISOString() } },
            }),
          });
        }
      });
    }
    close() {
      this.readyState = 3;
    }
  }

  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: PasswordSignInSocket,
  });
  t.after(() => {
    if (originalWs) Object.defineProperty(globalThis, 'WebSocket', originalWs);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  refs.length = 0;
  stateValues.length = 0;
  lastError = '';
  saveProfileCalls = 0;
  setActiveProfileCalls = 0;
  let receivedOnCommitted = false;
  saveProfileImpl = async (...args: unknown[]) => {
    saveProfileCalls += 1;
    const options = args[4] as { onReplace?: () => void; onCommitted?: () => void } | undefined;
    if (typeof options?.onCommitted === 'function') {
      receivedOnCommitted = true;
      options.onCommitted();
    }
    throw new Error('post-write readback failed');
  };
  setActiveProfileImpl = async () => {
    setActiveProfileCalls += 1;
  };
  connection.profiles = [profile];
  connection.gatewayUrl = 'ws://127.0.0.1:7788/ws';

  let controller = renderConnection();
  controller.actions.setSecret('correct horse battery');
  controller = renderConnection();
  await controller.actions.save();

  assert.equal(saveProfileCalls, 1);
  assert.equal(receivedOnCommitted, true, 'manual setup must forward onCommitted to saveProfile');
  assert.equal(setActiveProfileCalls, 0);
  assert.equal(lastError, 'post-write readback failed');
  assert.deepEqual(
    revokedSessionIds,
    [],
    'committed device session must not be revoked when post-write readback fails',
  );
});

test('the pairing prompt answers only by its buttons, and a dropped prompt frees the claim', async () => {
  connection.status = 'connected';
  connection.profiles = [profile];
  forgetLastPairing();
  refs.length = 0;
  stateValues.length = 0;
  dismissed.length = 0;
  renderConnection(pairingPayload);
  const open = feedback.confirms.getSnapshot();
  assert.equal(open?.dismissible, false, 'a stray tap cannot cancel a pairing link');
  assert.equal(feedback.confirms.back(), true);
  assert.equal(feedback.confirms.getSnapshot()?.closing, false);

  feedback.confirms.reset();
  await Promise.resolve();
  forgetLastPairing();
  assert.equal(claimPairing('another payload'), 'claimed', 'the dropped prompt released its claim');
  releasePairing();
  assert.deepEqual(dismissed, [], 'and navigated nowhere');
});

test('manual connection clears password and username drafts when the gateway URL changes and refuses stale submits', async () => {
  refs.length = 0;
  stateValues.length = 0;
  lastError = '';
  saveProfileCalls = 0;
  setActiveProfileCalls = 0;
  connection.profiles = [profile];
  connection.gatewayUrl = 'wss://gateway-a.example/ws';

  let controller = renderConnection();
  controller.actions.setSecret('password for gateway a');
  controller.actions.setUsername('owner-a');
  controller.actions.showUsername();
  controller = renderConnection();
  assert.equal(controller.viewModel.url, 'wss://gateway-a.example/ws');
  assert.equal(controller.viewModel.secret, 'password for gateway a');
  assert.equal(controller.viewModel.username, 'owner-a');
  assert.equal(controller.viewModel.usernameShown, true);

  // Editing the URL must immediately clear the password, username, and username visibility.
  controller.actions.setUrl('wss://gateway-b.example/ws');
  controller = renderConnection();
  assert.equal(controller.viewModel.url, 'wss://gateway-b.example/ws');
  assert.equal(controller.viewModel.secret, '');
  assert.equal(controller.viewModel.username, '');
  assert.equal(controller.viewModel.usernameShown, false);

  // Even if a stale URL/draft mismatch existed at save time, save() must fail closed without sending.
  controller.actions.setSecret('password for gateway b');
  controller = renderConnection();
  // Mutate the url state slot directly to simulate a pre-effect URL change before save().
  stateValues[1] = 'wss://gateway-c.example/ws';
  const staleController = renderConnection();
  await staleController.actions.save();
  assert.match(lastError, /Gateway URL changed/);
  assert.equal(saveProfileCalls, 0);
  const afterStale = renderConnection();
  assert.equal(afterStale.viewModel.secret, '');
});
