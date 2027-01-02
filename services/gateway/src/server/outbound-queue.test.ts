import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { Events, Methods } from '@farmslot/protocol';

import {
  clearOutboundQueue,
  type OutboundSendOptions,
  type OutboundSocket,
  sendEventFrame,
  sendOutboundFrame,
} from './outbound-queue.js';
import { sendResponse } from './send-response.js';

test('control RPC responses and events jump ahead of queued bulk terminal.data bursts on a real socket', async (t) => {
  const httpServer = createServer();
  const wss = new WebSocketServer({
    server: httpServer,
    perMessageDeflate: {
      clientNoContextTakeover: true,
      serverMaxWindowBits: 14,
      threshold: 0,
      zlibDeflateOptions: { level: 6, memLevel: 7 },
    },
  });
  t.after(() => {
    wss.close();
    httpServer.close();
  });

  const CHUNKS = 80;
  let seq = 0;
  let sentCallbacks = 0;

  wss.on('connection', (ws) => {
    ws.on('message', () => {
      for (let i = 0; i < CHUNKS; i++) {
        sendEventFrame(
          ws,
          Events.TERMINAL_DATA,
          { slotId: 's1', index: i, data: `chunk-${i}-${'x'.repeat(2048)}` },
          ++seq,
          () => {
            sentCallbacks++;
          },
        );
      }
      sendEventFrame(ws, Events.RESOURCE_CHANGED, { version: 1, epoch: 'e', changes: [] }, ++seq);
      sendResponse(
        ws,
        'ping-1',
        true,
        { ok: true, serverTimeMs: 123 },
        undefined,
        undefined,
        Methods.GATEWAY_PING,
      );
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate: true });
  t.after(() => client.close());
  await new Promise<void>((resolve) => client.once('open', resolve));

  const receivedBulkIndices: number[] = [];
  let bulkBeforePingRes = -1;
  let bulkBeforeEvent = -1;

  await new Promise<void>((resolve) => {
    client.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type: string;
        id?: string;
        event?: string;
        payload?: { index?: number };
      };
      if (frame.type === 'event' && frame.event === Events.TERMINAL_DATA) {
        receivedBulkIndices.push(frame.payload!.index!);
      } else if (frame.type === 'res' && frame.id === 'ping-1') {
        bulkBeforePingRes = receivedBulkIndices.length;
      } else if (frame.type === 'event' && frame.event === Events.RESOURCE_CHANGED) {
        bulkBeforeEvent = receivedBulkIndices.length;
      }
      if (bulkBeforePingRes >= 0 && bulkBeforeEvent >= 0 && receivedBulkIndices.length === CHUNKS) {
        resolve();
      }
    });
    client.send('start');
  });

  assert.ok(
    bulkBeforePingRes <= 1,
    `expected <= 1 bulk frame ahead of GATEWAY_PING response, got ${bulkBeforePingRes}`,
  );
  assert.ok(
    bulkBeforeEvent <= 1,
    `expected <= 1 bulk frame ahead of resource.changed event, got ${bulkBeforeEvent}`,
  );
  assert.deepEqual(
    receivedBulkIndices,
    Array.from({ length: CHUNKS }, (_, i) => i),
    'bulk terminal.data frames must stay strictly FIFO',
  );
  assert.equal(sentCallbacks, CHUNKS, 'every bulk frame must fire its backpressure callback');
});

test('clearOutboundQueue drops unsent queued frames and notifies callbacks with an error', () => {
  const sentData: string[] = [];
  const inFlightCallbacks: Array<(error?: Error) => void> = [];
  const ws: OutboundSocket = {
    readyState: WebSocket.OPEN,
    send(
      data: string,
      optsOrCb?: OutboundSendOptions | ((error?: Error) => void),
      maybeCb?: (error?: Error) => void,
    ) {
      sentData.push(data);
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      if (cb) inFlightCallbacks.push(cb);
    },
  };
  const errors: Array<Error | undefined> = [];
  sendOutboundFrame(ws, 'bulk', 'b1', undefined, (err) => errors.push(err));
  sendOutboundFrame(ws, 'bulk', 'b2', undefined, (err) => errors.push(err));
  sendOutboundFrame(ws, 'control', 'c1', undefined, (err) => errors.push(err));
  sendOutboundFrame(ws, 'event', 'e1', undefined, (err) => errors.push(err));
  assert.deepEqual(
    sentData,
    ['b1', 'c1'],
    'control jumps ahead of queued bulk; event waits behind control',
  );
  assert.equal(inFlightCallbacks.length, 2);
  clearOutboundQueue(ws);
  assert.equal(errors.length, 2, 'both queued frames (b2 and e1) were notified on clear');
  assert.ok(errors.every((error) => error instanceof Error));
});
