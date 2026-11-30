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
let onSecureSet: ((key: string) => void) | null = null;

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
      onSecureSet?.(key);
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
let recoverPendingProfileSaves: typeof import('./connection').recoverPendingProfileSaves;
let PENDING_PROFILE_SAVES_KEY: typeof import('./connection').PENDING_PROFILE_SAVES_KEY;
let profilesLib: typeof import('../lib/gateway-profiles');
let signInLib: typeof import('../lib/gateway-sign-in');

test.before(async () => {
  ({ useConnectionStore, recoverPendingProfileSaves, PENDING_PROFILE_SAVES_KEY } =
    await import('./connection'));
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
  assert.equal(
    asyncStore.has(PENDING_PROFILE_SAVES_KEY),
    false,
    'completed concurrent saves must clear the pending profile save journal',
  );
});

test('recoverPendingProfileSaves recovers interrupted password profile saves across all crash points without storing secrets in AsyncStorage', async () => {
  const newProfile: GatewayProfile = {
    id: 'crash-recovery-gw',
    name: 'Crash Recovery Gateway',
    url: 'wss://recover.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('crash-recovery-gw'),
  };

  // (a) Crash after writing the pending journal and BEFORE writing the refresh token to SecureStore:
  // recovery must clear the empty journal without creating an unbacked profile.
  asyncStore.clear();
  secureStore.clear();
  asyncStore.set(
    PENDING_PROFILE_SAVES_KEY,
    JSON.stringify({
      [newProfile.id]: { profile: newProfile, sessionId: personSession.session.id },
    }),
  );
  const afterPreSecureCrash = await recoverPendingProfileSaves();
  assert.equal(
    afterPreSecureCrash.some((p) => p.id === newProfile.id),
    false,
    'crash before SecureStore write must not publish an unbacked profile',
  );
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // (b) Crash AFTER writing the refresh token to SecureStore and BEFORE saving @farmslot:gatewayProfiles:
  // recovery must commit the profile into AsyncStorage, preserve the SecureStore session, and clear the journal.
  asyncStore.clear();
  secureStore.clear();
  const login = await profilesLib.prepareGatewayProfileLogin(newProfile, undefined, personSession);
  await login.credentials.sessionStorage.save(personSession);
  await login.commitVerifiedCredential(verifiedPerson);
  const pendingPayload = JSON.stringify({
    [newProfile.id]: { profile: newProfile, sessionId: personSession.session.id },
  });
  assert.equal(
    pendingPayload.includes(personSession.refreshToken),
    false,
    'pending profile journal in AsyncStorage must never hold secrets or refresh tokens',
  );
  asyncStore.set(PENDING_PROFILE_SAVES_KEY, pendingPayload);

  const afterBetweenWritesCrash = await recoverPendingProfileSaves();
  assert.equal(
    afterBetweenWritesCrash.some((p) => p.id === newProfile.id),
    true,
    'crash between SecureStore write and AsyncStorage commit must recover the profile',
  );
  assert.ok(asyncStore.get('@farmslot:gatewayProfiles')?.includes(newProfile.id));
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);
  assert.equal(
    (await profilesLib.readGatewayProfilePersonSession(newProfile))?.session.id,
    personSession.session.id,
  );

  // (c) Crash AFTER saving @farmslot:gatewayProfiles and BEFORE clearing the pending journal:
  // recovery must clear the stale journal without duplicating the already-committed profile.
  asyncStore.set(PENDING_PROFILE_SAVES_KEY, pendingPayload);
  const afterCommitCrash = await recoverPendingProfileSaves();
  assert.equal(
    afterCommitCrash.filter((p) => p.id === newProfile.id).length,
    1,
    'stale journal after AsyncStorage commit must not duplicate the profile',
  );
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // (d) Live saveProfile writes the non-secret pending journal BEFORE SecureStore.setItemAsync
  // and clears it once @farmslot:gatewayProfiles commits.
  asyncStore.clear();
  secureStore.clear();
  useConnectionStore.setState({ profiles: [], activeProfileId: '' });
  let sawJournalBeforeSecureStoreWrite = false;
  let journalContainedRefreshToken = false;
  onSecureSet = () => {
    const rawJournal = asyncStore.get(PENDING_PROFILE_SAVES_KEY);
    if (rawJournal?.includes(newProfile.id)) sawJournalBeforeSecureStoreWrite = true;
    if (rawJournal?.includes(personSession.refreshToken)) journalContainedRefreshToken = true;
  };
  try {
    await useConnectionStore
      .getState()
      .saveProfile(newProfile, undefined, personSession, verifiedPerson);
  } finally {
    onSecureSet = null;
  }
  assert.equal(
    sawJournalBeforeSecureStoreWrite,
    true,
    'saveProfile must journal non-secret profile metadata before writing to SecureStore',
  );
  assert.equal(journalContainedRefreshToken, false);
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // (e) Interrupted service-token profile save: crash AFTER writing verified service token to
  // SecureStore and BEFORE saving @farmslot:gatewayProfiles must recover the profile on startup
  // (and never write the token secret into the AsyncStorage journal).
  const tokenProfile: GatewayProfile = {
    id: 'crash-recovery-token-gw',
    name: 'Crash Recovery Token Gateway',
    url: 'wss://token-recover.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey('crash-recovery-token-gw'),
  };
  const serviceToken = 'fs_service_token_recovery_secret';
  const tokenSaveId = 'save-token-001';
  asyncStore.clear();
  secureStore.clear();
  const tokenJournalPayload = JSON.stringify({
    [tokenProfile.id]: {
      profile: tokenProfile,
      loginKind: 'token',
      sessionId: null,
      saveId: tokenSaveId,
      previousSessionId: null,
    },
  });
  assert.equal(tokenJournalPayload.includes(serviceToken), false);

  // Crash before SecureStore write: empty token journal is cleared without creating a profile.
  asyncStore.set(PENDING_PROFILE_SAVES_KEY, tokenJournalPayload);
  const afterPreTokenWriteCrash = await recoverPendingProfileSaves();
  assert.equal(
    afterPreTokenWriteCrash.some((p) => p.id === tokenProfile.id),
    false,
  );
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // Crash after SecureStore write with matching saveId: verified service-token profile is recovered.
  const tokenLogin = await profilesLib.prepareGatewayProfileLogin(
    tokenProfile,
    serviceToken,
    undefined,
    { saveId: tokenSaveId },
  );
  await tokenLogin.commitVerifiedCredential({
    ...verifiedPerson,
    principal: {
      id: 'svc-recover',
      generation: 0,
      displayName: 'Service',
      subjectKind: 'service',
      roles: [],
    },
  });
  asyncStore.set(PENDING_PROFILE_SAVES_KEY, tokenJournalPayload);
  const afterTokenWriteCrash = await recoverPendingProfileSaves();
  assert.equal(
    afterTokenWriteCrash.some((p) => p.id === tokenProfile.id),
    true,
    'crash between verified service-token SecureStore write and AsyncStorage commit must recover the profile',
  );
  assert.ok(asyncStore.get('@farmslot:gatewayProfiles')?.includes(tokenProfile.id));
  assert.equal(await profilesLib.readGatewayProfileSecret(tokenProfile), serviceToken);
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // (f) Interrupted upgrade of an EXISTING profile (`authMode: 'none'` -> `'token'` with service
  // token or person session): recovery must ONLY replay when SecureStore holds the credential
  // written by THIS journaled save (matching `saveId` or `sessionId`), never an older leftover token.
  const existingNoneProfile: GatewayProfile = {
    id: 'existing-upgrade-gw',
    name: 'Existing Gateway',
    url: 'wss://upgrade.example/ws',
    kind: 'remote',
    authMode: 'none',
  };
  const upgradedProfile: GatewayProfile = {
    ...existingNoneProfile,
    authMode: 'token',
    secretStorageKey: profilesLib.profileSecretStorageKey(existingNoneProfile.id),
  };

  // Leftover old service token in SecureStore (legacy plain string OR old v1 record without matching
  // saveId) when app crashes BEFORE writing the new token: MUST NOT flip `none` back to `token`!
  for (const staleSecretValue of [
    'fs_old_legacy_token',
    JSON.stringify({
      format: 'farmslot.profile-login.v1',
      kind: 'service',
      gatewayUrl: upgradedProfile.url,
      credential: 'fs_old_service_token',
      saveId: 'old-unrelated-save-id',
    }),
  ]) {
    asyncStore.clear();
    secureStore.clear();
    asyncStore.set('@farmslot:gatewayProfiles', JSON.stringify([existingNoneProfile]));
    secureStore.set(upgradedProfile.secretStorageKey!, staleSecretValue);
    asyncStore.set(
      PENDING_PROFILE_SAVES_KEY,
      JSON.stringify({
        [upgradedProfile.id]: {
          profile: upgradedProfile,
          loginKind: 'token',
          sessionId: null,
          saveId: 'new-crashed-save-id',
          previousSessionId: null,
        },
      }),
    );
    const afterStaleLeftoverCrash = await recoverPendingProfileSaves();
    assert.equal(
      afterStaleLeftoverCrash.find((p) => p.id === existingNoneProfile.id)?.authMode,
      'none',
      'leftover SecureStore token without matching saveId must not replay a crashed upgrade',
    );
    assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);
  }

  // Crash after SecureStore write (service token with matching saveId): existing profile is updated.
  asyncStore.clear();
  secureStore.clear();
  asyncStore.set('@farmslot:gatewayProfiles', JSON.stringify([existingNoneProfile]));
  const upgradeSaveId = 'upgrade-service-save-002';
  const upgradeTokenLogin = await profilesLib.prepareGatewayProfileLogin(
    upgradedProfile,
    'fs_upgraded_service_token',
    undefined,
    { saveId: upgradeSaveId },
  );
  await upgradeTokenLogin.commitVerifiedCredential({
    ...verifiedPerson,
    principal: {
      id: 'svc-upgrade',
      generation: 0,
      displayName: 'Service',
      subjectKind: 'service',
      roles: [],
    },
  });
  asyncStore.set(
    PENDING_PROFILE_SAVES_KEY,
    JSON.stringify({
      [upgradedProfile.id]: {
        profile: upgradedProfile,
        loginKind: 'token',
        sessionId: null,
        saveId: upgradeSaveId,
        previousSessionId: null,
      },
    }),
  );
  const afterTokenUpgradeCrash = await recoverPendingProfileSaves();
  const recoveredUpgradedToken = afterTokenUpgradeCrash.filter(
    (p) => p.id === existingNoneProfile.id,
  );
  assert.equal(recoveredUpgradedToken.length, 1);
  assert.equal(recoveredUpgradedToken[0]?.authMode, 'token');
  assert.equal(recoveredUpgradedToken[0]?.secretStorageKey, upgradedProfile.secretStorageKey);
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);

  // Crash after SecureStore write (person session with matching sessionId): existing profile is updated.
  asyncStore.clear();
  secureStore.clear();
  asyncStore.set('@farmslot:gatewayProfiles', JSON.stringify([existingNoneProfile]));
  const upgradePersonLogin = await profilesLib.prepareGatewayProfileLogin(
    upgradedProfile,
    undefined,
    personSession,
  );
  await upgradePersonLogin.credentials.sessionStorage.save(personSession);
  await upgradePersonLogin.commitVerifiedCredential(verifiedPerson);
  asyncStore.set(
    PENDING_PROFILE_SAVES_KEY,
    JSON.stringify({
      [upgradedProfile.id]: {
        profile: upgradedProfile,
        loginKind: 'person',
        sessionId: personSession.session.id,
        saveId: 'upgrade-person-save-003',
        previousSessionId: null,
      },
    }),
  );
  const afterPersonUpgradeCrash = await recoverPendingProfileSaves();
  const recoveredUpgradedPerson = afterPersonUpgradeCrash.filter(
    (p) => p.id === existingNoneProfile.id,
  );
  assert.equal(recoveredUpgradedPerson.length, 1);
  assert.equal(recoveredUpgradedPerson[0]?.authMode, 'token');
  assert.equal(recoveredUpgradedPerson[0]?.secretStorageKey, upgradedProfile.secretStorageKey);
  assert.equal(asyncStore.has(PENDING_PROFILE_SAVES_KEY), false);
});
