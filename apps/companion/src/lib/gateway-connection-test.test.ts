import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { Methods, type PersonSessionAuth, type RequestFrame } from '@farmslot/protocol';

import { signOutGatewayDevice, testGatewayConnection } from './gateway-connection-test';

/**
 * Run `work` on a test clock that advances 1 ms per event loop turn, so its deadlines of a few
 * milliseconds measure the order of events and never how busy the machine is.
 */
async function onTestClock<T>(t: TestContext, work: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let settled = false;
    const result = work();
    const settle = () => {
      settled = true;
    };
    result.then(settle, settle);
    for (let ms = 0; !settled && ms < 1_000; ms += 1) {
      await nextTurn();
      t.mock.timers.tick(1);
    }
    assert.ok(settled, 'the connection test settles within its own deadlines');
    return await result;
  } finally {
    t.mock.timers.reset();
  }
}

test('connection tests authenticate and prove gateway.ping before succeeding', async (t) => {
  const OriginalWebSocket = globalThis.WebSocket;
  const sentMethods: string[] = [];

  class TestWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = TestWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = TestWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      sentMethods.push(request.method);
      const payload =
        request.method === Methods.AUTH_CONNECT
          ? {
              ok: true,
              clientKind: 'companion',
              authMode: 'token',
              authenticatedAt: Date.now(),
              capabilities: {
                httpBearerAuth: true,
                voiceInstructionFormatting: true,
                gatewayPing: true,
              },
            }
          : { ok: true, serverTimeMs: Date.now() };
      const respond = () =>
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: request.id,
            ok: true,
            payload,
          }),
        } as MessageEvent);
      if (request.method === Methods.GATEWAY_PING) setTimeout(respond, 15);
      else queueMicrotask(respond);
    }

    close(): void {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    const result = await onTestClock(t, () =>
      testGatewayConnection(
        'ws://gateway.test/ws',
        { token: 'test-token' },
        { connectMs: 5, pingMs: 50 },
      ),
    );
    assert.deepEqual(sentMethods, [Methods.AUTH_CONNECT, Methods.GATEWAY_PING]);
    assert.equal(result.ok, true);
    assert.equal(result.authMode, 'token');
    assert.equal(result.gatewayPingSupported, true);
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('connection tests accept authenticated legacy gateways without calling gateway.ping', async () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const sentMethods: string[] = [];

  class LegacyWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = LegacyWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = LegacyWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      sentMethods.push(request.method);
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: request.id,
            ok: true,
            payload: {
              ok: true,
              clientKind: 'companion',
              authMode: 'token',
              authenticatedAt: Date.now(),
              capabilities: {
                httpBearerAuth: true,
                voiceInstructionFormatting: true,
              },
            },
          }),
        } as MessageEvent),
      );
    }

    close(): void {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = LegacyWebSocket as unknown as typeof WebSocket;
  try {
    const result = await testGatewayConnection('ws://legacy-gateway.test/ws', {
      token: 'test-token',
    });
    assert.deepEqual(sentMethods, [Methods.AUTH_CONNECT]);
    assert.equal(result.ok, true);
    assert.equal(result.gatewayPingSupported, false);
    assert.match(result.compatibilityHint ?? '', /older gateway.*update Farmslot/i);
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('connection tests reject an unsuccessful auth payload without probing ping', async () => {
  const OriginalWebSocket = globalThis.WebSocket;
  const sentMethods: string[] = [];

  class TestWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = TestWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = TestWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      sentMethods.push(request.method);
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: request.id,
            ok: true,
            payload: { ok: false },
          }),
        } as MessageEvent),
      );
    }

    close(): void {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    await assert.rejects(
      testGatewayConnection('ws://gateway.test/ws', { token: 'wrong-token' }),
      /authentication failed/i,
    );
    assert.deepEqual(sentMethods, [Methods.AUTH_CONNECT]);
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('connection tests reject an invalid gateway.ping payload', async () => {
  const OriginalWebSocket = globalThis.WebSocket;

  class TestWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = TestWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = TestWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      const payload =
        request.method === Methods.AUTH_CONNECT
          ? {
              ok: true,
              clientKind: 'companion',
              authMode: 'token',
              authenticatedAt: Date.now(),
              capabilities: {
                httpBearerAuth: true,
                voiceInstructionFormatting: true,
                gatewayPing: true,
              },
            }
          : { ok: true };
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: request.id,
            ok: true,
            payload,
          }),
        } as MessageEvent),
      );
    }

    close(): void {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    await assert.rejects(
      testGatewayConnection('ws://gateway.test/ws', { token: 'test-token' }),
      /invalid ping response/i,
    );
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

test('connection tests enforce a separate bounded ping timeout after authentication', async (t) => {
  const OriginalWebSocket = globalThis.WebSocket;

  class PingBlackholeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = PingBlackholeWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = PingBlackholeWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      if (request.method !== Methods.AUTH_CONNECT) return;
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            type: 'res',
            id: request.id,
            ok: true,
            payload: {
              ok: true,
              clientKind: 'companion',
              authMode: 'token',
              authenticatedAt: Date.now(),
              capabilities: {
                httpBearerAuth: true,
                voiceInstructionFormatting: true,
                gatewayPing: true,
              },
            },
          }),
        } as MessageEvent),
      );
    }

    close(): void {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = PingBlackholeWebSocket as unknown as typeof WebSocket;
  try {
    await assert.rejects(
      onTestClock(t, () =>
        testGatewayConnection(
          'ws://gateway.test/ws',
          { token: 'test-token' },
          { connectMs: 10, pingMs: 15 },
        ),
      ),
      /ping timed out after 15ms/,
    );
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});

for (const malformed of [
  {
    name: 'null response frame',
    response: null,
    error: /malformed response frame.*update Farmslot/i,
  },
  {
    name: 'null authentication payload',
    response: {
      type: 'res',
      id: 'connection-test-auth',
      ok: true,
      payload: null,
    },
    error: /malformed authentication response.*update Farmslot/i,
  },
]) {
  test(`connection tests control ${malformed.name} failures`, async () => {
    const OriginalWebSocket = globalThis.WebSocket;

    class MalformedWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;

      readyState = MalformedWebSocket.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => {
          this.readyState = MalformedWebSocket.OPEN;
          this.onopen?.();
        });
      }

      send(_data: string): void {
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify(malformed.response),
          } as MessageEvent),
        );
      }

      close(): void {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = MalformedWebSocket as unknown as typeof WebSocket;
    try {
      await assert.rejects(
        testGatewayConnection('ws://gateway.test/ws', { token: 'test-token' }),
        malformed.error,
      );
    } finally {
      globalThis.WebSocket = OriginalWebSocket;
    }
  });
}

test('signing a device out refreshes its saved login, connects, then revokes the session', async (t) => {
  const OriginalWebSocket = globalThis.WebSocket;
  let sentMethods: string[] = [];
  let answerRevoke = true;
  const now = new Date();
  const session = {
    id: 'a'.repeat(32),
    principalId: 'person',
    principalGeneration: 0,
    deviceName: 'Mobile Companion',
    deviceKind: 'companion' as const,
    createdAt: now.toISOString(),
    lastRefreshedAt: now.toISOString(),
    refreshExpiresAt: new Date(now.getTime() + 30 * 86400_000).toISOString(),
    revokedAt: null,
  };
  const signedIn: PersonSessionAuth = {
    session,
    refreshToken: `fsr_${'a'.repeat(32)}_${'r'.repeat(43)}`,
  };
  let saved: PersonSessionAuth | null = signedIn;

  class TestWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;

    readyState = TestWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.readyState = TestWebSocket.OPEN;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const request = JSON.parse(data) as RequestFrame;
      sentMethods.push(request.method);
      if (request.method === Methods.AUTH_SESSION_REVOKE) {
        // The gateway closes a revoked session's sockets right after it answers the revoke.
        setImmediate(() => {
          this.readyState = 3;
          this.onclose?.();
        });
        if (!answerRevoke) return;
      }
      const payload =
        request.method === Methods.AUTH_SESSION_REFRESH
          ? {
              session,
              refreshToken: saved?.refreshToken,
              accessToken: `fsa_${'a'.repeat(32)}_${'s'.repeat(43)}`,
              accessExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
            }
          : request.method === Methods.AUTH_CONNECT
            ? {
                ok: true,
                clientKind: 'companion',
                authMode: 'token',
                authenticatedAt: Date.now(),
                principal: {
                  id: 'person',
                  displayName: 'Arthur',
                  subjectKind: 'person',
                  roles: [],
                },
                capabilities: { httpBearerAuth: true, voiceInstructionFormatting: true },
              }
            : { session: { ...session, revokedAt: new Date().toISOString() } };
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({ type: 'res', id: request.id, ok: true, payload }),
        } as MessageEvent),
      );
    }

    close(): void {
      this.readyState = 3;
    }
  }

  const signOut = () =>
    signOutGatewayDevice(
      'ws://gateway.test/ws',
      {
        personSessionRequired: true,
        sessionStorage: {
          load: async () => saved,
          save: async (value) => {
            // A keystore write takes longer than the gateway takes to close the socket.
            await new Promise((resolve) => setTimeout(resolve, 5));
            saved = value;
          },
        },
      },
      { connectMs: 50, pingMs: 50 },
    );
  globalThis.WebSocket = TestWebSocket as unknown as typeof WebSocket;
  try {
    await onTestClock(t, signOut);
    assert.deepEqual(sentMethods, [
      Methods.AUTH_SESSION_REFRESH,
      Methods.AUTH_CONNECT,
      Methods.AUTH_SESSION_REVOKE,
    ]);
    assert.equal(saved, null);

    // A close before the gateway answers the revoke is not a confirmed sign-out.
    answerRevoke = false;
    sentMethods = [];
    saved = signedIn;
    await assert.rejects(onTestClock(t, signOut), /closed before confirming the sign-out/);
    assert.equal(sentMethods.at(-1), Methods.AUTH_SESSION_REVOKE);
  } finally {
    globalThis.WebSocket = OriginalWebSocket;
  }
});
