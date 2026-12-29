import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import test from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { openMeteredSocket } from './wire-meter.test-support.js';
import { UNCOMPRESSED } from './wire-secrets.js';
import { liftPreAuthPayloadLimit, webSocketLimits } from './ws-limits.js';

test('only clients on another machine get compression, and it cannot hide a large frame', async (t) => {
  const httpServer = createServer();
  let from = '';
  httpServer.on('connection', (socket) => {
    if (from) Object.defineProperty(socket, 'remoteAddress', { value: from });
  });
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
  const connect = async (remoteAddress: string, forwardedFor?: string) => {
    from = remoteAddress;
    const accepted = new Promise<WebSocket>((resolve) => wss.once('connection', resolve));
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`, {
      headers: forwardedFor === undefined ? {} : { 'X-Forwarded-For': forwardedFor },
    });
    const closed = new Promise<number>((resolve) => client.once('close', resolve));
    const server = await accepted;
    server.on('error', () => undefined); // An oversized frame; the close code is what counts.
    if (client.readyState !== WebSocket.OPEN)
      await new Promise<void>((resolve) => client.once('open', () => resolve()));
    return { client, server, closed };
  };
  const text = 'x'.repeat(100 * 1024);

  assert.equal((await connect('')).client.extensions, '');

  const own = Object.values(networkInterfaces()).flatMap((nic) => nic?.map((n) => n.address) ?? []);
  const mapped = own.filter((address) => address.includes('.')).map((ip) => `::FFFF:${ip}`);
  const spelled = ['0:0:0:0:0:0:0:1', '::ffff:7f00:1', ...mapped];
  for (const local of ['', '127.0.0.1', '::1', ...spelled, ...own])
    assert.equal((await connect('', local)).client.extensions, '', `via proxy from ${local}`);
  for (const remote of ['192.0.2.1', '2001:db8::1', '127.0.0.1, 192.0.2.1', '192.0.2.1, 127.0.0.1'])
    assert.match((await connect('', remote)).client.extensions, /permessage-deflate/, remote);

  const stranger = await connect('192.0.2.1');
  assert.match(stranger.client.extensions, /permessage-deflate/);
  stranger.client.send(text);
  assert.equal(await stranger.closed, 1009, 'the limit applies to the inflated size');

  const member = await connect('192.0.2.1');
  liftPreAuthPayloadLimit({ ws: member.server, authenticated: true, maxPayload: 1024 ** 2 });
  const received = new Promise<string>((resolve) =>
    member.server.once('message', (raw) => resolve(raw.toString())),
  );
  member.client.send(text);
  assert.equal(await received, text);
  const echoed = new Promise<string>((resolve) =>
    member.client.once('message', (raw) => resolve(raw.toString())),
  );
  member.server.send(text);
  assert.equal(await echoed, text);
});

test('a remote socket keeps its window: a small frame like the last one costs almost nothing', async (t) => {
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
  const accepted = new Promise<WebSocket>((resolve) => wss.once('connection', resolve));
  const phone = await openMeteredSocket(`ws://127.0.0.1:${address.port}`);
  t.after(() => phone.ws.terminate());
  const server = await accepted;
  // The gateway keeps a window; a client, whose frames carry sign-in tokens, must not.
  assert.match(phone.negotiated, /client_no_context_takeover/);
  assert.match(phone.negotiated, /server_max_window_bits=14/);
  assert.doesNotMatch(phone.negotiated, /server_no_context_takeover/);

  const delta = (sequence: number) =>
    JSON.stringify({
      type: 'event',
      event: 'native.session.delta',
      payload: { sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e', sequence, text: 'and then ' },
    });
  const send = async (text: string, options = {}) => {
    const count = phone.frames.length;
    server.send(text, options);
    while (phone.frames.length === count) await new Promise((resolve) => setImmediate(resolve));
    return phone.frames.at(-1)!;
  };
  const first = await send(delta(1));
  const second = await send(delta(2));
  assert.ok(first.compressed && second.compressed, 'no size floor');
  assert.ok(second.bytes < 20 && second.bytes * 5 < first.bytes, `${first.bytes}, ${second.bytes}`);

  // An exempt frame goes out whole and never enters the window: its text costs full price later.
  const secret = 'Zq8vN2xK7pLw4TfYb3RsHd9JcMgAe6Uu';
  const exempt = await send(JSON.stringify({ secret }), UNCOMPRESSED);
  assert.equal(exempt.compressed, false);
  assert.ok(exempt.payload.includes(secret));
  const guess = await send(JSON.stringify({ secret }));
  assert.ok(guess.compressed && guess.bytes > secret.length * 0.75, 'no earlier copy to refer to');
});
