import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewayAuthConnectResult, PersonDeviceSession } from '@farmslot/protocol';

import {
  companionSignInPlan,
  exchangeCompanionSignIn,
  keepCompanionSignIn,
  resolveCompanionSignIn,
  signInFieldMissing,
} from './gateway-sign-in';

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
  assert.deepEqual(companionSignInPlan('  '), { kind: 'none' });
  assert.deepEqual(companionSignInPlan(token), { kind: 'token', token });
  assert.deepEqual(companionSignInPlan('my long password', 'second'), {
    kind: 'session',
    reading: { password: 'my long password', principalId: 'second' },
  });
  const code = 'C'.repeat(32);
  assert.deepEqual(companionSignInPlan(code, 'second'), { kind: 'session', reading: { code } });
  const saved = await resolveCompanionSignIn('ws://localhost:7777', 'my long password', {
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
  const result = await exchangeCompanionSignIn('wss://gateway.example', {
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
    keepCompanionSignIn(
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

test('sign-in field: Companion reports PRINCIPAL_REQUIRED so the username field can appear', async (t) => {
  installSocket(t);
  FakeSocket.reply = (socket, frame) =>
    socket.respond(frame.id, false, {
      code: 'PRINCIPAL_REQUIRED',
      message: 'Enter your username too.',
    });
  await assert.rejects(
    exchangeCompanionSignIn('wss://gateway.example', { password: 'shared password' }),
    (error: unknown) => (error as { code?: string }).code === 'PRINCIPAL_REQUIRED',
  );
});

test('sign-in field: Companion settings refuse an empty field for a profile that signs in', () => {
  assert.equal(signInFieldMissing('token', '  '), true);
  assert.equal(signInFieldMissing('password', ''), true);
  assert.equal(signInFieldMissing('none', ''), false);
  assert.equal(signInFieldMissing(undefined, ''), false);
  assert.equal(signInFieldMissing('token', 'my long password'), false);
});

test('sign-in field: Companion refuses a second device session before spending the password', async () => {
  let exchanged = false;
  await assert.rejects(
    resolveCompanionSignIn('ws://localhost:7777', 'my long password', {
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
    exchangeCompanionSignIn('ws://192.168.128.61:7777', { password: 'my long password' }),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.deepEqual(sockets[0]?.sent ?? [], []);
});
