import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { openMeteredSocket } from '../server/wire-meter.test-support.js';
import { webSocketLimits } from '../server/ws-limits.js';

import { admitScreenSubscriber, createScreenSubscriber } from './screen-subscribers.js';

test('video crosses a compressed socket with RSV1 clear while JSON stays deflated', async (t) => {
  const httpServer = createServer();
  const wss = new WebSocketServer({
    server: httpServer,
    ...webSocketLimits(httpServer, 1024 ** 2),
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const address = httpServer.address();
  assert(address && typeof address === 'object');

  for (const [protocolVersion, magic] of [
    [2, 0xde],
    [1, 0xdf],
  ] as const) {
    const accepted = new Promise<WebSocket>((resolve) => wss.once('connection', resolve));
    const viewer = await openMeteredSocket(`ws://127.0.0.1:${address.port}`);
    t.after(() => viewer.ws.terminate());
    const server = await accepted;
    assert.match(viewer.negotiated, /permessage-deflate/);

    const sub = createScreenSubscriber(
      { ws: server, resourceIndex: 0, protocolVersion, requestedTier: 'focus' },
      { streamTier: () => 'focus', requestKeyframe: () => {} },
    );
    admitScreenSubscriber(sub);
    const payload = randomBytes(4096);
    const json = JSON.stringify({ type: 'event', event: 'wire.probe', payload: 'a'.repeat(200) });

    server.send(json);
    sub.handler({
      payload,
      keyFrame: true,
      discontinuity: false,
      geometryTrusted: true,
      captureGen: 1,
      geomGen: 1,
      seq: 1,
      width: 390,
      height: 844,
      capturePtsUs: 1,
    });
    server.send(json);
    const deadline = Date.now() + 2_000;
    while (viewer.frames.length < 3) {
      assert.ok(Date.now() < deadline, `only ${viewer.frames.length} of 3 frames arrived`);
      await new Promise((resolve) => setImmediate(resolve));
    }

    assert.deepEqual(
      viewer.frames.map(({ compressed }) => compressed),
      [true, false, true],
      `0x${magic.toString(16)} between two JSON events`,
    );
    const video = viewer.frames[1]!.payload;
    assert.equal(video[0], magic);
    assert.deepEqual(video.subarray(-payload.length), payload);
  }
});
