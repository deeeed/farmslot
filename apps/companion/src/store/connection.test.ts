import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { GatewayAuthConnectResult, PersonSessionAuth } from '@farmslot/protocol';

import type { GatewayProfile } from '../lib/gateway-profiles';

const asyncStore = new Map<string, string>();
const secureStore = new Map<string, string>();
let failAsyncSetKey: string | null = null;
let failAsyncGetKey: string | null = null;
let failAsyncRemoveKey: string | null = null;
let asyncSetDelayMs = 0;

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: {
    getItem: async (key: string) => {
      if (failAsyncGetKey === key) throw new Error('AsyncStorage readback failed');
      return asyncStore.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      if (asyncSetDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, asyncSetDelayMs));
      }
      if (failAsyncSetKey === key) throw new Error('AsyncStorage unavailable');
      asyncStore.set(key, value);
    },
    removeItem: async (key: string) => {
      if (failAsyncRemoveKey === key) throw new Error('AsyncStorage remove failed');
      asyncStore.delete(key);
    },
    multiSet: async (entries: Array<[string, string]>) => {
      for (const [k, v] of entries) asyncStore.set(k, v);
    },
  },
});
mock.module('expo-network', {
  namedExports: { addNetworkStateListener: () => ({ remove: () => undefined }) },
});
mock.module('react-native', {
  namedExports: {
    Platform: { OS: 'ios' },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => undefined }),
    },
  },
});
mock.module('expo-constants', { defaultExport: { expoConfig: { extra: {} } } });
mock.module('expo-secure-store', {
  namedExports: {
    getItemAsync: async (key: string) => secureStore.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      secureStore.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      secureStore.delete(key);
    },
  },
});
mock.module('../lib/notifications', {
  namedExports: {
    notifyRunCompleted: async () => undefined,
    notifyViolation: () => undefined,
  },
});

let useConnectionStore: typeof import('./connection').useConnectionStore;
let profilesLib: typeof import('../lib/gateway-profiles');
let signInLib: typeof import('../lib/gateway-sign-in');

test.before(async () => {
  ({ useConnectionStore } = await import('./connection'));
  profilesLib = await import('../lib/gateway-profiles');
  signInLib = await import('../lib/gateway-sign-in');
});

test.beforeEach(() => {
  asyncStore.clear();
  secureStore.clear();
  failAsyncSetKey = null;
  failAsyncRemoveKey = null;
  useConnectionStore.setState({
    profiles: [],
    activeProfileId: '',
    client: null,
  });
});

const personSession: PersonSessionAuth = {
  refreshToken: `fsr_${'e'.repeat(32)}_${'r'.repeat(43)}`,
  session: {
    id: 'e'.repeat(32),
    principalId: 'owner',
    principalGeneration: 0,
    deviceName: 'Mobile Companion',
    deviceKind: 'companion',
    createdAt: '2026-10-30T03:00:00.000Z',
    lastRefreshedAt: '2026-10-30T03:00:00.000Z',
    refreshExpiresAt: '2026-11-29T03:00:00.000Z',
    revokedAt: null,
  },
};

const verifiedPerson: GatewayAuthConnectResult = {
  ok: true,
  clientKind: 'companion',
  authMode: 'token',
  authenticatedAt: 1,
  capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
  principal: {
    id: 'owner',
    generation: 0,
    displayName: 'Owner',
    subjectKind: 'person',
    roles: [],
  },
};

test('setProfileAuth throws when the target profile disappeared so keepCompanionSignIn revokes the grant', async () => {
  let revoked = false;
  await assert.rejects(
    signInLib.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession,
        verification: verifiedPerson,
        discard: async () => {
          revoked = true;
        },
      },
      ({ onReplace, onCommitted }) =>
        useConnectionStore
          .getState()
          .setProfileAuth('deleted-profile', 'token', '', personSession, verifiedPerson, {
            onReplace,
            onCommitted,
          }),
    ),
    /removed while signing in/i,
  );
  assert.equal(revoked, true);
});

test('saveProfile rolls back SecureStore when AsyncStorage fails, and setProfileAuth keeps committed login on activation failure', async () => {
  const existingProfile: GatewayProfile = {
    id: 'prod-gw',
    name: 'Prod Gateway',
    url: 'wss://gw.example',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('prod-gw'),
  };
  useConnectionStore.setState({
    profiles: [existingProfile],
    activeProfileId: existingProfile.id,
  });
  const seed = await profilesLib.prepareGatewayProfileLogin(existingProfile, 'fs_old_service_key');
  await seed.commitVerifiedCredential({
    ...verifiedPerson,
    principal: {
      id: 'svc-old',
      generation: 0,
      displayName: 'Old Svc',
      subjectKind: 'service',
      roles: [],
    },
  });
  assert.equal(await profilesLib.readGatewayProfileSecret(existingProfile), 'fs_old_service_key');

  // If AsyncStorage fails during saveProfile, SecureStore rolls back BEFORE discard revokes the grant.
  failAsyncSetKey = '@farmslot:gatewayProfiles';
  let revokedOnStorageFailure = false;
  await assert.rejects(
    signInLib.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession,
        verification: verifiedPerson,
        discard: async () => {
          assert.equal(
            await profilesLib.readGatewayProfileSecret(existingProfile),
            'fs_old_service_key',
          );
          revokedOnStorageFailure = true;
        },
      },
      ({ onReplace, onCommitted }) =>
        useConnectionStore
          .getState()
          .setProfileAuth(existingProfile.id, 'token', '', personSession, verifiedPerson, {
            onReplace,
            onCommitted,
          }),
      { profile: existingProfile },
    ),
    /AsyncStorage unavailable/,
  );
  assert.equal(revokedOnStorageFailure, true);
  assert.equal(await profilesLib.readGatewayProfileSecret(existingProfile), 'fs_old_service_key');

  // If saveProfile succeeds and post-save activation fails (e.g. removing SIGNED_OUT_KEY throws),
  // keepCompanionSignIn must NOT roll back or revoke the committed login.
  failAsyncSetKey = null;
  failAsyncRemoveKey = '@farmslot:signedOut';
  let revokedOnActivationFailure = false;
  await assert.rejects(
    signInLib.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession,
        verification: verifiedPerson,
        discard: async () => {
          revokedOnActivationFailure = true;
        },
      },
      ({ onReplace, onCommitted }) =>
        useConnectionStore
          .getState()
          .setProfileAuth(existingProfile.id, 'token', '', personSession, verifiedPerson, {
            onReplace,
            onCommitted,
          }),
      { profile: existingProfile },
    ),
    /AsyncStorage remove failed/,
  );
  assert.equal(revokedOnActivationFailure, false);
  assert.equal(
    (await profilesLib.readGatewayProfilePersonSession(existingProfile))?.session.id,
    personSession.session.id,
  );
});

test('saveProfile treats AsyncStorage.setItem as the commit point and never rolls back or revokes if post-write readback fails', async () => {
  asyncStore.clear();
  secureStore.clear();
  failAsyncSetKey = null;
  failAsyncGetKey = null;
  failAsyncRemoveKey = null;

  const newProfile: GatewayProfile = {
    id: 'added-gw',
    name: 'Added Gateway',
    url: 'wss://added.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('added-gw'),
  };
  useConnectionStore.setState({ profiles: [], activeProfileId: '' });

  failAsyncGetKey = '@farmslot:gatewayProfiles';
  let revoked = false;
  try {
    await assert.rejects(
      signInLib.keepCompanionSignIn(
        {
          authMode: 'token',
          personSession,
          verification: verifiedPerson,
          discard: async () => {
            revoked = true;
          },
        },
        ({ onReplace, onCommitted }) =>
          useConnectionStore
            .getState()
            .saveProfile(newProfile, undefined, personSession, verifiedPerson, {
              onReplace,
              onCommitted,
            }),
        { profile: newProfile },
      ),
      /AsyncStorage readback failed/,
    );
  } finally {
    failAsyncGetKey = null;
  }

  assert.equal(
    revoked,
    false,
    'committed profile session must not be revoked on post-write readback failure',
  );
  assert.equal(
    (await profilesLib.readGatewayProfilePersonSession(newProfile))?.session.id,
    personSession.session.id,
    'SecureStore credential must remain intact once profile metadata is written to AsyncStorage',
  );
  assert.ok(
    asyncStore.get('@farmslot:gatewayProfiles')?.includes('added-gw'),
    'profile metadata must remain persisted in AsyncStorage',
  );
});

test('saveProfile rolls back SecureStore and revokes the exchanged device session when a person-token save fails at AsyncStorage.setItem', async (t) => {
  asyncStore.clear();
  secureStore.clear();
  failAsyncSetKey = null;
  failAsyncGetKey = null;
  failAsyncRemoveKey = null;

  const existingProfile: GatewayProfile = {
    id: 'person-token-gw',
    name: 'Person Token Gateway',
    url: 'wss://gw.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('person-token-gw'),
  };
  useConnectionStore.setState({
    profiles: [existingProfile],
    activeProfileId: existingProfile.id,
  });
  const seed = await profilesLib.prepareGatewayProfileLogin(existingProfile, 'fs_old_service_key');
  await seed.commitVerifiedCredential({
    ...verifiedPerson,
    principal: {
      id: 'svc-old',
      generation: 0,
      displayName: 'Old Svc',
      subjectKind: 'service',
      roles: [],
    },
  });
  assert.equal(await profilesLib.readGatewayProfileSecret(existingProfile), 'fs_old_service_key');

  const exchangedId = 'd'.repeat(32);
  const now = Date.now();
  const exchangedGrant = {
    accessToken: `fsa_${exchangedId}_${'a'.repeat(43)}`,
    accessExpiresAt: new Date(now + 3600_000).toISOString(),
    refreshToken: `fsr_${exchangedId}_${'r'.repeat(43)}`,
    session: {
      id: exchangedId,
      principalId: 'owner',
      principalGeneration: 0,
      deviceName: 'Mobile Companion',
      deviceKind: 'companion' as const,
      createdAt: new Date(now).toISOString(),
      lastRefreshedAt: new Date(now).toISOString(),
      refreshExpiresAt: new Date(now + 86_400_000).toISOString(),
      revokedAt: null,
    },
  };
  const revokedSessions: string[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  class FakePersonTokenSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    constructor(readonly url: string) {
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as {
        id: string;
        method: string;
        params?: Record<string, unknown>;
      };
      const reply = (ok: boolean, body: unknown) =>
        setImmediate(() =>
          this.onmessage?.({
            data: JSON.stringify(
              ok
                ? { type: 'res', id: frame.id, ok: true, payload: body }
                : { type: 'res', id: frame.id, ok: false, error: body },
            ),
          }),
        );
      if (frame.method === 'auth.connect') {
        if (frame.params?.token === 'fs_person_issued_token') {
          reply(false, { code: 'AUTH_PERSON_SESSION_REQUIRED', message: 'Exchange required' });
        } else {
          reply(true, verifiedPerson);
        }
      } else if (
        frame.method === 'auth.session.exchange' ||
        frame.method === 'auth.session.refresh'
      ) {
        reply(true, exchangedGrant);
      } else if (frame.method === 'gateway.ping') {
        reply(true, { ok: true, serverTime: Date.now() });
      } else if (frame.method === 'auth.session.revoke') {
        if (typeof frame.params?.sessionId === 'string') {
          revokedSessions.push(frame.params.sessionId);
        }
        reply(true, {
          session: { ...exchangedGrant.session, revokedAt: new Date().toISOString() },
        });
      }
    }
    close() {
      this.readyState = 3;
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: FakePersonTokenSocket,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  failAsyncSetKey = '@farmslot:gatewayProfiles';
  try {
    await assert.rejects(
      useConnectionStore
        .getState()
        .saveProfile(existingProfile, 'fs_person_issued_token', undefined, undefined),
      /AsyncStorage unavailable/,
    );
  } finally {
    failAsyncSetKey = null;
  }

  assert.equal(
    await profilesLib.readGatewayProfileSecret(existingProfile),
    'fs_old_service_key',
    'previous SecureStore service credential must be restored when AsyncStorage fails after person-token exchange',
  );
  assert.deepEqual(
    revokedSessions,
    [exchangedId],
    'exchanged device session must be revoked on the gateway when AsyncStorage fails',
  );
});

test('concurrent saveProfile calls serialize profile-list persistence so neither overwrites the other', async () => {
  asyncStore.clear();
  secureStore.clear();
  failAsyncSetKey = null;
  failAsyncGetKey = null;
  failAsyncRemoveKey = null;
  useConnectionStore.setState({ profiles: [], activeProfileId: '' });

  const profileA: GatewayProfile = {
    id: 'concurrent-a',
    name: 'Concurrent A',
    url: 'wss://a.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('concurrent-a'),
  };
  const profileB: GatewayProfile = {
    id: 'concurrent-b',
    name: 'Concurrent B',
    url: 'wss://b.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('concurrent-b'),
  };
  const sessionA: PersonSessionAuth = {
    refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
    session: {
      ...personSession.session,
      id: 'a'.repeat(32),
    },
  };
  const sessionB: PersonSessionAuth = {
    refreshToken: `fsr_${'b'.repeat(32)}_${'r'.repeat(43)}`,
    session: {
      ...personSession.session,
      id: 'b'.repeat(32),
    },
  };

  asyncSetDelayMs = 25;
  try {
    await Promise.all([
      useConnectionStore.getState().saveProfile(profileA, undefined, sessionA, verifiedPerson),
      useConnectionStore.getState().saveProfile(profileB, undefined, sessionB, verifiedPerson),
    ]);
  } finally {
    asyncSetDelayMs = 0;
  }

  const persisted = JSON.parse(asyncStore.get('@farmslot:gatewayProfiles') ?? '[]') as Array<{
    id: string;
  }>;
  const persistedIds = persisted.map((entry) => entry.id).sort();
  assert.deepEqual(persistedIds, ['concurrent-a', 'concurrent-b']);
  const stateIds = useConnectionStore
    .getState()
    .profiles.map((entry) => entry.id)
    .sort();
  assert.ok(stateIds.includes('concurrent-a'));
  assert.ok(stateIds.includes('concurrent-b'));
});
