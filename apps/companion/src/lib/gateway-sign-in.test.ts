import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import type { GatewayAuthConnectResult, PersonDeviceSession } from '@farmslot/protocol';

import type { GatewayProfile } from './gateway-profiles';

const secrets = new Map<string, string>();
let failNextSecureGetError: Error | null = null;
mock.module('react-native', { namedExports: { Platform: { OS: 'ios' } } });
mock.module('expo-constants', { defaultExport: { expoConfig: { extra: {} } } });
mock.module('expo-secure-store', {
  namedExports: {
    getItemAsync: async (key: string) => {
      if (failNextSecureGetError) {
        const error = failNextSecureGetError;
        failNextSecureGetError = null;
        throw error;
      }
      return secrets.get(key) ?? null;
    },
    setItemAsync: async (key: string, value: string) => {
      secrets.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      secrets.delete(key);
    },
  },
});
test.beforeEach(() => {
  secrets.clear();
  failNextSecureGetError = null;
});

let profiles: typeof import('./gateway-profiles');
let signIn: typeof import('./gateway-sign-in');
test.before(async () => {
  profiles = await import('./gateway-profiles');
  signIn = await import('./gateway-sign-in');
});

type Frame = { id: string; method: string; params: Record<string, unknown> };

class FakeSocket {
  static reply: (socket: FakeSocket, frame: Frame) => void = () => {};
  onopen?: () => void;
  onerror?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  readonly sent: Frame[] = [];
  constructor(readonly url: string) {
    setImmediate(() => this.onopen?.());
  }
  send(data: string) {
    const frame = JSON.parse(data) as Frame;
    this.sent.push(frame);
    setImmediate(() => FakeSocket.reply(this, frame));
  }
  respond(id: string, ok: boolean, body: unknown) {
    this.onmessage?.({
      data: JSON.stringify(
        ok ? { type: 'res', id, ok, payload: body } : { type: 'res', id, ok, error: body },
      ),
    });
  }
  close() {}
}

const id = 'a'.repeat(32);
const session: PersonDeviceSession = {
  id,
  principalId: 'second',
  principalGeneration: 0,
  deviceName: 'Mobile Companion',
  deviceKind: 'companion',
  createdAt: '2026-10-30T03:00:00.000Z',
  lastRefreshedAt: '2026-10-30T03:00:00.000Z',
  refreshExpiresAt: '2026-11-29T03:00:00.000Z',
  revokedAt: null,
};
const grant = {
  accessToken: `fsa_${id}_${'x'.repeat(43)}`,
  accessExpiresAt: '2026-10-30T04:00:00.000Z',
  refreshToken: `fsr_${id}_${'y'.repeat(43)}`,
  session,
};
const verified: GatewayAuthConnectResult = {
  ok: true,
  clientKind: 'companion',
  authMode: 'token',
  authenticatedAt: 1,
  capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
  principal: {
    id: 'second',
    generation: 0,
    displayName: 'Second',
    subjectKind: 'person',
    roles: [],
  },
};

function installSocket(t: test.TestContext): FakeSocket[] {
  const opened: FakeSocket[] = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  class Tracked extends FakeSocket {
    constructor(url: string) {
      super(url);
      opened.push(this);
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Tracked });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });
  return opened;
}

test('sign-in field: Companion saves a token, nothing, or a device session but never a password', async () => {
  const token = `fs_${'c'.repeat(32)}_secret`;
  assert.deepEqual(signIn.companionSignInPlan('  '), { kind: 'none' });
  assert.deepEqual(signIn.companionSignInPlan(token), { kind: 'token', token });
  assert.deepEqual(signIn.companionSignInPlan('my long password', 'second'), {
    kind: 'session',
    reading: { password: 'my long password', principalId: 'second' },
  });
  const code = 'C'.repeat(32);
  assert.deepEqual(signIn.companionSignInPlan(code, 'second'), {
    kind: 'session',
    reading: { code },
  });
  const saved = await signIn.resolveCompanionSignIn('ws://localhost:7777', 'my long password', {
    exchange: async (_url, reading) => {
      assert.deepEqual(reading, { password: 'my long password' });
      return {
        personSession: { session, refreshToken: grant.refreshToken },
        verification: verified,
        discard: async () => undefined,
      };
    },
  });
  assert.equal(saved.authMode, 'token');
  assert.equal(saved.secret, undefined);
  assert.ok(!JSON.stringify(saved).includes('my long password'));
});

test('sign-in field: Companion exchanges over wss://, verifies, and can sign the grant out again', async (t) => {
  const sockets = installSocket(t);
  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.session.exchange') socket.respond(frame.id, true, grant);
    else socket.respond(frame.id, true, frame.method === 'auth.connect' ? verified : {});
  };
  const result = await signIn.exchangeCompanionSignIn('wss://gateway.example', {
    password: 'my long password',
  });
  assert.equal(result.personSession.session.principalId, 'second');
  assert.ok(!('accessToken' in result.personSession));
  assert.deepEqual(
    sockets[0]!.sent.map((frame) => [frame.method, frame.params]),
    [
      [
        'auth.session.exchange',
        { password: 'my long password', deviceName: 'Mobile Companion', deviceKind: 'companion' },
      ],
      ['auth.connect', { clientKind: 'companion', token: grant.accessToken }],
    ],
  );
  await result.discard();
  assert.deepEqual(
    sockets[1]!.sent.map((frame) => [frame.method, frame.params]),
    [
      ['auth.connect', { clientKind: 'companion', token: grant.accessToken }],
      ['auth.session.revoke', { sessionId: session.id }],
    ],
  );
});

test('sign-in field: Companion signs out a grant its profile save refused', async () => {
  let discarded = false;
  const refusal = new Error('Sign out this device before replacing its person login.');
  await assert.rejects(
    signIn.keepCompanionSignIn(
      {
        authMode: 'token',
        discard: async () => {
          discarded = true;
        },
      },
      async () => {
        throw refusal;
      },
    ),
    (error: unknown) => error === refusal,
  );
  assert.equal(discarded, true);
});

test('sign-in field: failed save rolls back SecureStore before revoking and preserves committed logins on activation error', async () => {
  const profile: GatewayProfile = {
    id: 'existing-profile',
    name: 'Existing',
    url: 'wss://gateway.example',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: 'existing-profile-key',
  };
  const previousService = {
    ok: true,
    clientKind: 'companion',
    authMode: 'token',
    authenticatedAt: 1,
    capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
    principal: {
      id: 'svc-prev',
      generation: 0,
      displayName: 'Prev',
      subjectKind: 'service',
      roles: [],
    },
  } as GatewayAuthConnectResult;
  // Seed an existing working service credential in SecureStore.
  const initialLogin = await profiles.prepareGatewayProfileLogin(profile, 'fs_prev_working_secret');
  await initialLogin.commitVerifiedCredential(previousService);
  assert.equal(await profiles.readGatewayProfileSecret(profile), 'fs_prev_working_secret');

  const events: string[] = [];
  const personSession = { session, refreshToken: grant.refreshToken };
  await assert.rejects(
    signIn.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession,
        discard: async () => {
          // SecureStore must already be restored BEFORE the failed grant is revoked.
          assert.equal(await profiles.readGatewayProfileSecret(profile), 'fs_prev_working_secret');
          assert.equal(await profiles.readGatewayProfilePersonSession(profile), null);
          events.push('discard');
        },
      },
      async ({ onReplace }) => {
        const nextLogin = await profiles.prepareGatewayProfileLogin(
          profile,
          undefined,
          personSession,
          { onReplace },
        );
        await nextLogin.credentials.sessionStorage.save(personSession);
        await nextLogin.commitVerifiedCredential(verified);
        events.push('wrote-secure-store');
        throw new Error('AsyncStorage write failed');
      },
      { profile },
    ),
    /AsyncStorage write failed/,
  );
  assert.deepEqual(events, ['wrote-secure-store', 'discard']);
  assert.equal(await profiles.readGatewayProfileSecret(profile), 'fs_prev_working_secret');

  // Once durable persistence commits, a post-save activation error must NOT roll back or revoke.
  let revokedAfterCommit = false;
  await assert.rejects(
    signIn.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession,
        discard: async () => {
          revokedAfterCommit = true;
        },
      },
      async ({ onReplace, onCommitted }) => {
        const nextLogin = await profiles.prepareGatewayProfileLogin(
          profile,
          undefined,
          personSession,
          { onReplace },
        );
        await nextLogin.credentials.sessionStorage.save(personSession);
        await nextLogin.commitVerifiedCredential(verified);
        onCommitted();
        throw new Error('Post-save activation failed');
      },
      { profile },
    ),
    /Post-save activation failed/,
  );
  assert.equal(revokedAfterCommit, false);
  assert.equal(
    (await profiles.readGatewayProfilePersonSession(profile))?.session.id,
    personSession.session.id,
  );
});

test('sign-in field: blank submission verifies unauthenticated gateway access before saving', async (t) => {
  installSocket(t);
  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.connect') {
      socket.respond(frame.id, false, {
        code: 'AUTH_FAILED',
        message: 'Gateway authentication failed: token_missing.',
      });
    }
  };
  await assert.rejects(
    signIn.resolveCompanionSignIn('ws://127.0.0.1:7777', '   '),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'AUTH_REQUIRED' &&
      /requires sign-in/i.test(error.message),
  );

  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.connect') {
      socket.respond(frame.id, true, {
        ...verified,
        authMode: 'none',
        principal: { id: 'local-admin', displayName: 'Local', subjectKind: 'person', roles: [] },
      });
    }
  };
  const unsigned = await signIn.resolveCompanionSignIn('ws://127.0.0.1:7777', '');
  assert.equal(unsigned.authMode, 'none');
  assert.equal(unsigned.verification?.authMode, 'none');
});

test('sign-in field: Companion reports PRINCIPAL_REQUIRED so the username field can appear', async (t) => {
  installSocket(t);
  FakeSocket.reply = (socket, frame) =>
    socket.respond(frame.id, false, {
      code: 'PRINCIPAL_REQUIRED',
      message: 'Enter your username too.',
    });
  await assert.rejects(
    signIn.exchangeCompanionSignIn('wss://gateway.example', { password: 'shared password' }),
    (error: unknown) => (error as { code?: string }).code === 'PRINCIPAL_REQUIRED',
  );
});

test('sign-in field: Companion settings refuse an empty field for a profile that signs in', () => {
  assert.equal(signIn.signInFieldMissing('token', '  '), true);
  assert.equal(signIn.signInFieldMissing('password', ''), true);
  assert.equal(signIn.signInFieldMissing('none', ''), false);
  assert.equal(signIn.signInFieldMissing(undefined, ''), false);
  assert.equal(signIn.signInFieldMissing('token', 'my long password'), false);
});

test('sign-in field: Companion refuses a second device session before spending the password', async () => {
  let exchanged = false;
  await assert.rejects(
    signIn.resolveCompanionSignIn('ws://localhost:7777', 'my long password', {
      heldSession: { session, refreshToken: grant.refreshToken },
      exchange: async () => {
        exchanged = true;
        throw new Error('must not exchange');
      },
    }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_SESSION_HELD',
  );
  assert.equal(exchanged, false);
});

test('sign-in field: Companion never sends a password over plain ws:// to a LAN address', async (t) => {
  const sockets = installSocket(t);
  FakeSocket.reply = (socket, frame) => socket.respond(frame.id, true, grant);
  await assert.rejects(
    signIn.exchangeCompanionSignIn('ws://192.168.128.61:7777', { password: 'my long password' }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(sockets.length, 0);
});

test('sign-in field: Companion refuses to send a password if a socket opens on a downgraded ws:// URL', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const opened: FakeSocket[] = [];
  class RedirectedSocket extends FakeSocket {
    constructor(_url: string) {
      // Simulate a transport that redirected wss:// to cleartext ws:// before onopen.
      super('ws://192.168.128.61:7777/ws');
      opened.push(this);
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: RedirectedSocket });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });
  await assert.rejects(
    signIn.exchangeCompanionSignIn('wss://gateway.example/ws', { password: 'my long password' }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0]!.sent, []);
});

test('sign-in field: Companion rejects parser-disagreement URLs and opens the exact canonicalized loopback IPv6 URL', async (t) => {
  const sockets = installSocket(t);
  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.session.exchange') socket.respond(frame.id, true, grant);
    else if (frame.method === 'auth.connect') socket.respond(frame.id, true, verified);
    else socket.respond(frame.id, true, {});
  };
  for (const ambiguous of [
    'ws://localhost@evil.com/',
    'ws://localhost\\evil.com',
    'ws://localhost#@evil.com',
    'ws://127.0.0.1.evil.com:7777/ws',
  ]) {
    await assert.rejects(
      signIn.exchangeCompanionSignIn(ambiguous, { password: 'my long password' }),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
      ambiguous,
    );
  }
  assert.equal(sockets.length, 0);

  // Valid bracketed IPv6 loopback URLs pass strict validation and connect to the canonical URL.
  await signIn.exchangeCompanionSignIn('WS://[::1]:7800/ws', { password: 'my long password' });
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]!.url, 'ws://[::1]:7800/ws');

  await signIn.exchangeCompanionSignIn('ws://[::ffff:127.0.0.1]:7800/ws', {
    password: 'my long password',
  });
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1]!.url, 'ws://[::ffff:127.0.0.1]:7800/ws');
});

test('sign-in field: Android password sign-in requires the compiled native redirect-protection capability', async (t) => {
  const sockets = installSocket(t);
  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.session.exchange') socket.respond(frame.id, true, grant);
    else if (frame.method === 'auth.connect') socket.respond(frame.id, true, verified);
    else socket.respond(frame.id, true, {});
  };

  // Pre-fix Android binary (native capability absent or false) fails closed before opening a socket,
  // regardless of JS config or runtimeVersion strings.
  for (const capability of [false, undefined]) {
    await assert.rejects(
      signIn.exchangeCompanionSignIn(
        'wss://gateway.example/ws',
        { password: 'my long password' },
        { platformOs: 'android', nativeWebSocketRedirectsDisabled: capability },
      ),
      (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
    );
  }
  assert.equal(sockets.length, 0);

  // Pairing codes remain usable on older Android builds; passwords succeed only when the native
  // FarmslotWebSocketSecurity module reports redirectsDisabled === true.
  await signIn.exchangeCompanionSignIn(
    'wss://gateway.example/ws',
    { code: 'C'.repeat(32) },
    { platformOs: 'android', nativeWebSocketRedirectsDisabled: false },
  );
  assert.equal(sockets.length, 1);

  await signIn.exchangeCompanionSignIn(
    'wss://gateway.example/ws',
    { password: 'my long password' },
    { platformOs: 'android', nativeWebSocketRedirectsDisabled: true },
  );
  assert.equal(sockets.length, 2);

  // If Android is identified and NativeModules or getConstants() throws, retain platformOs: 'android'
  // with nativeWebSocketRedirectsDisabled: false so password sign-in fails closed.
  const thrownConstantsRuntime = await signIn.resolveCompanionNativeRuntime(async () => ({
    Platform: { OS: 'android' },
    NativeModules: {
      FarmslotWebSocketSecurity: {
        getConstants: () => {
          throw new Error('bridge unavailable');
        },
      },
    },
  }));
  assert.deepEqual(thrownConstantsRuntime, {
    platformOs: 'android',
    nativeWebSocketRedirectsDisabled: false,
  });
  await assert.rejects(
    signIn.exchangeCompanionSignIn(
      'wss://gateway.example/ws',
      { password: 'my long password' },
      thrownConstantsRuntime,
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(sockets.length, 2);

  const thrownGetterRuntime = await signIn.resolveCompanionNativeRuntime(async () => ({
    Platform: { OS: 'android' },
    get NativeModules(): never {
      throw new Error('NativeModules access failed');
    },
  }));
  assert.deepEqual(thrownGetterRuntime, {
    platformOs: 'android',
    nativeWebSocketRedirectsDisabled: false,
  });

  // If importing react-native fails or Platform.OS is missing, fail closed rather than treating
  // an unknown runtime as non-Android.
  const failedImportRuntime = await signIn.resolveCompanionNativeRuntime(async () => {
    throw new Error('Cannot find module react-native');
  });
  assert.deepEqual(failedImportRuntime, {
    platformOs: 'unknown',
    nativeWebSocketRedirectsDisabled: false,
  });
  await assert.rejects(
    signIn.exchangeCompanionSignIn(
      'wss://gateway.example/ws',
      { password: 'my long password' },
      failedImportRuntime,
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  await assert.rejects(
    signIn.exchangeCompanionSignIn(
      'wss://gateway.example/ws',
      { password: 'my long password' },
      {},
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(sockets.length, 2);
});

test('sign-in field: Companion revokes a just-minted grant when follow-up auth.connect verification fails', async (t) => {
  const sockets = installSocket(t);
  let connectAttempts = 0;
  FakeSocket.reply = (socket, frame) => {
    if (frame.method === 'auth.session.exchange') {
      socket.respond(frame.id, true, grant);
    } else if (frame.method === 'auth.connect') {
      connectAttempts += 1;
      if (connectAttempts === 1) {
        // First auth.connect returns a mismatched principal, failing verification.
        socket.respond(frame.id, true, {
          ...verified,
          principal: { ...verified.principal!, id: 'different-person' },
        });
      } else {
        // Second auth.connect is the cleanup socket authenticating to revoke the grant.
        socket.respond(frame.id, true, verified);
      }
    } else {
      socket.respond(frame.id, true, {});
    }
  };
  await assert.rejects(
    signIn.exchangeCompanionSignIn('wss://gateway.example', { password: 'my long password' }),
    /did not verify this person sign-in/i,
  );
  assert.equal(sockets.length, 2);
  assert.deepEqual(
    sockets[1]!.sent.map((frame) => [frame.method, frame.params]),
    [
      ['auth.connect', { clientKind: 'companion', token: grant.accessToken }],
      ['auth.session.revoke', { sessionId: session.id }],
    ],
  );
});

test('sign-in rollback propagates SecureStore read failures instead of silently treating rollback as a no-op', async () => {
  const profile: GatewayProfile = {
    id: 'rollback-read-error',
    name: 'Rollback Profile',
    url: 'wss://gateway.example/ws',
    kind: 'remote',
    authMode: 'token',
    secretStorageKey: profiles.profileSecretStorageKey('rollback-read-error'),
  };
  const previousStored = JSON.stringify({
    format: 1,
    kind: 'service',
    gatewayUrl: profile.url,
    credential: 'fs_old_service_token',
  });
  const newStored = JSON.stringify({
    format: 1,
    kind: 'person',
    gatewayUrl: profile.url,
    auth: { refreshToken: grant.refreshToken, session },
  });
  secrets.set(profile.secretStorageKey!, newStored);

  let discarded = false;
  await assert.rejects(
    signIn.keepCompanionSignIn(
      {
        authMode: 'token',
        personSession: { refreshToken: grant.refreshToken, session },
        verification: verified,
        discard: async () => {
          discarded = true;
        },
      },
      async ({ onReplace }) => {
        onReplace(previousStored);
        failNextSecureGetError = new Error('Keychain locked during rollback read');
        throw new Error('AsyncStorage write failed');
      },
      { profile },
    ),
    (error: unknown) =>
      error instanceof AggregateError &&
      error.message.includes('AsyncStorage write failed') &&
      error.message.includes('Keychain locked during rollback read'),
  );
  assert.equal(discarded, true);
  assert.equal(
    secrets.get(profile.secretStorageKey!),
    newStored,
    'test confirms SecureStore still held the new session when read failed, so surfacing the error is critical',
  );
});

test('late Android WebSocket onopen after sign-in timeout closes immediately without sending credentials', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  const created: LateSocket[] = [];
  class LateSocket {
    onopen?: () => void;
    onerror?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string }) => void;
    readonly sent: string[] = [];
    closeCalls = 0;
    constructor(readonly url: string) {
      created.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close() {
      this.closeCalls += 1;
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: LateSocket });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    t.mock.timers.reset();
    if (descriptor) Object.defineProperty(globalThis, 'WebSocket', descriptor);
    else Reflect.deleteProperty(globalThis, 'WebSocket');
  });

  const signInPromise = signIn.exchangeCompanionSignIn(
    'wss://gateway.example/ws',
    { password: 'do not send after timeout' },
    { platformOs: 'android', nativeWebSocketRedirectsDisabled: true },
  );
  // Advance past SIGN_IN_TIMEOUT_MS (20s) before the socket ever opens.
  t.mock.timers.tick(20_000);
  await assert.rejects(signInPromise, /could not connect|timed out|reachable|gateway/i);
  assert.equal(created.length, 1);
  const socket = created[0]!;
  assert.equal(socket.closeCalls, 1);

  // Android React Native can still deliver onopen after timeout once the TCP/TLS handshake finishes.
  socket.onopen?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    socket.sent,
    [],
    'expired sign-in socket must never send password or pairing code on late onopen',
  );
  assert.equal(socket.closeCalls, 2, 'late onopen must immediately close the expired socket');
});
