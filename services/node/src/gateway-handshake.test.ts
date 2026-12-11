import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import WebSocket, { WebSocketServer } from 'ws';

import type { GatewayAuthConnectResult, RequestFrame } from '@farmslot/protocol';

import {
  authenticateNode,
  authenticateWhileDiscovering,
  GatewayRequestError,
  isDeterministicHandshakeRejection,
  registerNode,
  sendGatewayRequest,
} from './gateway-handshake.js';

type Responder = (frame: RequestFrame, server: WebSocket) => void;

/** A real ws server whose reply policy each test chooses. */
async function serverWith(respond: Responder) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  wss.on('connection', (server) => {
    server.on('message', (raw) => respond(JSON.parse(raw.toString()) as RequestFrame, server));
  });
  const { port } = wss.address() as { port: number };
  const client = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(client, 'open');
  return {
    client,
    close: async () => {
      for (const socket of wss.clients) socket.terminate();
      client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function listenerCounts(socket: WebSocket) {
  return {
    message: socket.listenerCount('message'),
    close: socket.listenerCount('close'),
    error: socket.listenerCount('error'),
  };
}

async function rejection(promise: Promise<unknown>): Promise<GatewayRequestError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GatewayRequestError, `expected GatewayRequestError, got ${error}`);
    return error;
  }
  throw new Error('expected the request to reject');
}

test('a refusal frame rejects with the gateway code, message and action, then cleans up', async () => {
  const harness = await serverWith((frame, server) => {
    server.send(
      JSON.stringify({
        type: 'res',
        id: frame.id,
        ok: false,
        error: {
          code: 'AUTH_FORBIDDEN',
          message: 'Native node owner must match its server-issued assignment',
          userAction: 'bind the node to its owner and reconnect',
        },
      }),
    );
  });
  try {
    const before = listenerCounts(harness.client);
    const error = await rejection(
      registerNode(harness.client, { machine: 'm', pid: 1, capabilities: [] }),
    );
    assert.equal(error.code, 'AUTH_FORBIDDEN');
    assert.equal(error.message, 'Native node owner must match its server-issued assignment');
    assert.equal(error.userAction, 'bind the node to its owner and reconnect');
    assert.equal(isDeterministicHandshakeRejection(error), true);
    assert.deepEqual(listenerCounts(harness.client), before);
    assert.equal(harness.client.readyState, WebSocket.OPEN, 'the helper never closes the socket');
  } finally {
    await harness.close();
  }
});

test('a silent gateway times out and releases its listeners', async () => {
  const harness = await serverWith(() => {
    // Never answer: the registration frame is swallowed exactly like the
    // fire-and-forget bug this helper replaces.
  });
  try {
    const before = listenerCounts(harness.client);
    const error = await rejection(
      sendGatewayRequest(harness.client, 'node.connect', {}, { timeoutMs: 50 }),
    );
    assert.equal(error.code, 'TIMEOUT');
    assert.match(error.message, /node\.connect within 50ms/u);
    assert.equal(isDeterministicHandshakeRejection(error), false);
    assert.deepEqual(listenerCounts(harness.client), before);
  } finally {
    await harness.close();
  }
});

test('a socket closed mid-request settles with the close code and cleans up', async () => {
  const harness = await serverWith((_frame, server) => {
    server.close(1011, 'internal gateway error');
  });
  try {
    const before = listenerCounts(harness.client);
    const closed = once(harness.client, 'close');
    const error = await rejection(
      authenticateNode(harness.client, { machine: 'm', credential: { token: 'secret-token' } }),
    );
    assert.equal(error.code, 'SOCKET_CLOSED');
    assert.match(error.message, /auth\.connect \(close 1011 internal gateway error\)/u);
    assert.doesNotMatch(error.message, /secret-token/u, 'failure lines never carry the credential');
    assert.equal(isDeterministicHandshakeRejection(error), false);
    await closed;
    assert.deepEqual(listenerCounts(harness.client), before);
  } finally {
    await harness.close();
  }
});

test('a socket that is not open rejects immediately instead of throwing synchronously', async () => {
  const client = new WebSocket('ws://127.0.0.1:1');
  client.on('error', () => {
    // The refused connection is the point; the assertion below is on the request.
  });
  const error = await rejection(sendGatewayRequest(client, 'auth.connect', {}));
  assert.equal(error.code, 'SOCKET_NOT_OPEN');
  client.terminate();
});

test('auth then registration resolve on their own ACKs while unrelated frames flow past', async () => {
  const seen: string[] = [];
  const harness = await serverWith((frame, server) => {
    seen.push(frame.method);
    // Interleave traffic that is NOT the answer: a gateway-initiated request
    // and an event, exactly what the gateway pushes right after node.connect.
    server.send(
      JSON.stringify({ type: 'req', id: 'auto-metrics', method: 'system.metrics.subscribe' }),
    );
    server.send(JSON.stringify({ type: 'event', event: 'node.connected', payload: {} }));
    server.send('not-json');
    if (frame.method === 'auth.connect') {
      const params = frame.params as { clientKind: string; token?: string };
      assert.equal(params.clientKind, 'node');
      assert.equal(params.token, 'node-secret');
      server.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { ok: true } }));
      return;
    }
    if (frame.method === 'node.connect') {
      const params = frame.params as {
        machine: string;
        nativeSessions?: unknown;
        gatewayUrl?: string;
        execCancellation?: boolean;
        taskRuntime?: 1;
      };
      assert.equal(params.machine, 'proof-node');
      assert.deepEqual(params.nativeSessions, { ownerPrincipalId: 'owner-1' });
      assert.equal(params.gatewayUrl, 'ws://10.0.0.5:7777');
      assert.equal(params.execCancellation, true);
      assert.equal(params.taskRuntime, 1);
      server.send(
        JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { registered: true } }),
      );
    }
  });
  try {
    const before = listenerCounts(harness.client);
    const auth = await authenticateNode(harness.client, {
      machine: 'proof-node',
      credential: { token: 'node-secret' },
    });
    assert.equal(auth.ok, true);
    const registration = await registerNode(harness.client, {
      machine: 'proof-node',
      pid: process.pid,
      capabilities: [],
      nativeSessions: { ownerPrincipalId: 'owner-1' },
      gatewayUrl: 'ws://10.0.0.5:7777',
      execCancellation: true,
      taskRuntime: 1,
    });
    assert.deepEqual(registration, { registered: true });
    assert.deepEqual(seen, ['auth.connect', 'node.connect']);
    assert.deepEqual(listenerCounts(harness.client), before);
  } finally {
    await harness.close();
  }
});

test('only gateway-evaluated refusals count as deterministic', () => {
  for (const code of [
    'AUTH_FAILED',
    'AUTH_FORBIDDEN',
    'AUTH_RATE_LIMITED',
    'INVALID_PARAMS',
    'PROTOCOL_INCOMPATIBLE',
  ]) {
    assert.equal(isDeterministicHandshakeRejection(new GatewayRequestError(code, code)), true);
  }
  for (const code of ['TIMEOUT', 'SOCKET_CLOSED', 'SOCKET_ERROR', 'INTERNAL_ERROR']) {
    assert.equal(isDeterministicHandshakeRejection(new GatewayRequestError(code, code)), false);
  }
  assert.equal(isDeterministicHandshakeRejection(new Error('AUTH_FORBIDDEN')), false);
});

for (const gatewayVersion of ['0.76.0', '0.80.0']) {
  test(`registration accepts compatible gateway ${gatewayVersion} and sends both declarations`, async () => {
    const harness = await serverWith((frame, server) => {
      const params = frame.params as Record<string, unknown>;
      assert.equal(params.minimumProtocolVersion, '0.76.0');
      assert.equal(params.minimumRuntimeVersion, '0.42.0');
      assert.equal(typeof params.runtimeVersion, 'string');
      server.send(
        JSON.stringify({
          type: 'res',
          id: frame.id,
          ok: true,
          payload: {
            registered: true,
            protocolVersion: gatewayVersion,
            minimumProtocolVersion: '0.76.0',
            runtimeVersion: '0.43.0',
            minimumRuntimeVersion: '0.42.0',
          },
        }),
      );
    });
    try {
      const result = await registerNode(harness.client, {
        machine: 'compatibility-fixture',
        pid: 1,
        capabilities: [],
      });
      assert.equal(result.registered, true);
      assert.equal(result.protocolVersion, gatewayVersion);
    } finally {
      await harness.close();
    }
  });
}

test('a nonconforming gateway reply with a declared break closes and refuses registration', async () => {
  const harness = await serverWith((frame, server) => {
    server.send(
      JSON.stringify({
        type: 'res',
        id: frame.id,
        ok: true,
        payload: {
          registered: true,
          protocolVersion: '9.0.0',
          minimumProtocolVersion: '9.0.0',
          runtimeVersion: '0.43.0',
          minimumRuntimeVersion: '0.42.0',
        },
      }),
    );
  });
  try {
    await assert.rejects(
      registerNode(harness.client, { machine: 'compatibility-fixture', pid: 1, capabilities: [] }),
      (error) => {
        assert(error instanceof GatewayRequestError);
        assert.equal(error.code, 'PROTOCOL_INCOMPATIBLE');
        assert.match(error.message, /declared minimum 9\.0\.0/);
        assert.equal(isDeterministicHandshakeRejection(error), true);
        return true;
      },
    );
  } finally {
    await harness.close();
  }
});

test('missing issued pilot identity requires operator action, not rapid retry', () => {
  for (const code of ['NODE_LINK_IDENTITY_REQUIRED'])
    assert.equal(
      isDeterministicHandshakeRejection(new GatewayRequestError(code, 'Pilot not ready')),
      true,
    );
});

test('a refusal because another process holds the machine retries at the ceiling', () => {
  const refused = new GatewayRequestError(
    'NODE_ALREADY_CONNECTED',
    'Node m is already connected (pid 1); refused pid 2',
    'Stop the duplicate node process for m',
  );
  assert.equal(isDeterministicHandshakeRejection(refused), true);
});

test('a refusal while another connection for the machine is being admitted retries quickly', () => {
  const busy = new GatewayRequestError(
    'NODE_ADMISSION_IN_PROGRESS',
    'Another connection for node m is being admitted; refused pid 2',
  );
  assert.equal(isDeterministicHandshakeRejection(busy), false);
});

test('auth.connect is sent before discovery starts, and its reply settles while discovery is held', async (t) => {
  const accepted: GatewayAuthConnectResult = {
    ok: true,
    clientKind: 'node',
    authMode: 'token',
    authenticatedAt: 1_700_000_000_000,
    capabilities: { httpBearerAuth: true, voiceInstructionFormatting: false },
  };
  const { client, close } = await serverWith((frame, server) =>
    server.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: accepted })),
  );
  const order: string[] = [];
  const send = client.send;
  t.mock.method(client, 'send', function (this: unknown, ...args: unknown[]) {
    order.push(`send ${(JSON.parse(String(args[0])) as RequestFrame).method}`);
    return Reflect.apply(send, this, args);
  });
  let finish!: (value: string) => void;
  const ack = once(client, 'message');
  const started = authenticateWhileDiscovering(
    client,
    { machine: 'fixture-machine', credential: { token: 'node-secret' } },
    () => {
      order.push('discover');
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    },
  );
  // Released at teardown too, so a regression that makes authentication wait fails, not hangs.
  t.after(async () => {
    finish('capabilities');
    await close();
  });
  let authentication: GatewayAuthConnectResult | undefined;
  void started.authentication.then((result) => (authentication = result));

  assert.deepEqual(order, ['send auth.connect', 'discover']);
  await ack;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(authentication, accepted);
  finish('capabilities');
  assert.equal(await started.discovery, 'capabilities');
});
