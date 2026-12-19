import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';

import { type WebSocket as ServerSocket, WebSocketServer } from 'ws';

import {
  encodeStreamFrameV2,
  Events,
  Methods,
  type RequestFrame,
  type StreamFrameV2,
} from '@farmslot/protocol';

import { gatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

import { DeviceLiveSession, type DeviceLiveState } from './device-live-session';
import { DeviceStreamSocket, streamAuthParams } from './device-stream-socket';

const unexpected = () => assert.fail();
const target = { slotId: 'app-1', resourceId: 'ios-sim' };
const headers = gatewayHttpAuthHeaders({ token: 'stream-secret' });

function frame(resourceIndex: number, seq: number): Uint8Array {
  return encodeStreamFrameV2({
    keyFrame: true,
    discontinuity: false,
    geometryTrusted: true,
    captureGen: 1,
    geomGen: 1,
    seq,
    width: 360,
    height: 780,
    capturePtsUs: seq,
    resourceIndex,
    payload: Uint8Array.of(0, 0, 1, 0x65),
  });
}

/** A socket server that speaks the gateway's frames; `answer` decides each reply. */
async function serve(
  t: TestContext,
  answer: (request: RequestFrame, socket: ServerSocket) => unknown,
): Promise<{ url: string; requests: RequestFrame[]; upgrades: string[] }> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => {
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const requests: RequestFrame[] = [];
  const upgrades: string[] = [];
  server.on('connection', (socket, upgrade) => {
    upgrades.push(`${upgrade.url} ${JSON.stringify(upgrade.headers)}`);
    socket.on('message', (data) => {
      const request = JSON.parse(String(data)) as RequestFrame;
      requests.push(request);
      const payload = answer(request, socket);
      if (payload !== undefined)
        socket.send(JSON.stringify({ type: 'res', id: request.id, ok: true, payload }));
      if (request.method === Methods.STREAM_SUBSCRIBE) {
        socket.send(frame(3, 1));
        socket.send(frame(5, 2));
      }
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { url: `ws://127.0.0.1:${address.port}`, requests, upgrades };
}

test('the credential travels in auth.connect only, for a token and for a password', async (t) => {
  assert.deepEqual(streamAuthParams(headers), { token: 'stream-secret' });
  assert.deepEqual(streamAuthParams(gatewayHttpAuthHeaders({ password: 'pä:ss word' })), {
    password: 'pä:ss word',
  });
  assert.deepEqual(streamAuthParams({}), {});

  const gateway = await serve(t, () => ({ ok: true }));
  const socket = new DeviceStreamSocket(gateway.url, target, {
    onFrame: unexpected,
    onTier: unexpected,
    onClosed: unexpected,
  });
  t.after(() => socket.close());
  await socket.authenticate(headers);
  assert.deepEqual(gateway.requests[0]?.params, {
    clientKind: 'companion',
    token: 'stream-secret',
  });
  assert.equal(gateway.upgrades.join().includes('stream-secret'), false);
});

test('the keyframe sent right behind the subscribe response is not lost', async (t) => {
  const gateway = await serve(t, (request, socket) => {
    if (request.method !== Methods.STREAM_SUBSCRIBE) return { ok: true };
    const farmEvent = { type: 'event', event: Events.FLEET_UPDATED, payload: {} };
    socket.send(JSON.stringify(farmEvent));
    return { ok: true, resourceIndex: 3, protocolVersion: 2, effectiveTier: 'grid' };
  });
  const frames: StreamFrameV2[] = [];
  const tiers: string[] = [];
  const socket = new DeviceStreamSocket(gateway.url, target, {
    onFrame: (received) => frames.push(received),
    onTier: (tier) => tiers.push(tier),
    onClosed: unexpected,
  });
  t.after(() => socket.close());
  await socket.authenticate(headers);
  await socket.subscribe('grid');
  // The next reply follows both frames on the wire.
  await socket.requestKeyframe();
  assert.deepEqual(
    frames.map(({ resourceIndex, seq }) => [resourceIndex, seq]),
    [[3, 1]],
  );
  assert.deepEqual(tiers, ['grid']);
});

test('live video falls back with a reason when the player or the node cannot do it', async (t) => {
  const gateway = await serve(t, () => ({ ok: true, protocolVersion: 1 }));
  const attempt = (ready: boolean | null) =>
    new Promise<DeviceLiveState>((resolve) => {
      const session = new DeviceLiveSession({
        url: gateway.url,
        headers,
        target,
        tier: 'grid',
        inject: unexpected,
        onChange: (state) => state.phase === 'snapshot' && resolve(state),
        firstFrameTimeoutMs: ready === null ? 20 : 5_000,
      });
      if (ready !== null)
        session.playerMessage(JSON.stringify({ type: 'ready', supported: ready }));
    });
  assert.match((await attempt(false)).reason ?? '', /cannot decode/);
  assert.equal(gateway.requests.length, 0);
  assert.match((await attempt(true)).reason ?? '', /older video format/);
  assert.match((await attempt(null)).reason ?? '', /No video frame arrived/);
});
