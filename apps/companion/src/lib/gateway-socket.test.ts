import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

type Listener = (event: Record<string, unknown>) => void;
const listeners = new Map<string, Listener>();
const calls: unknown[][] = [];
let installed = true;
let accepts = true;
const nativeModule = {
  connect: (...args: unknown[]) => calls.push(['connect', ...args]),
  send: (...args: unknown[]) => {
    calls.push(['send', ...args]);
    return accepts;
  },
  close: (...args: unknown[]) => calls.push(['close', ...args]),
  addListener: (name: string, listener: Listener) => {
    listeners.set(name, listener);
    return { remove: () => listeners.delete(name) };
  },
};
mock.module('expo-modules-core', {
  namedExports: { requireOptionalNativeModule: () => (installed ? nativeModule : null) },
});
const emit = (name: string, event: Record<string, unknown>) => listeners.get(name)!(event);

class StandardSocket {
  static made: StandardSocket[] = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    StandardSocket.made.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

/** A fresh copy of the module, which looks its native half up once. */
async function load(t: test.TestContext, product: string | undefined, hasModule: boolean) {
  const { navigator, WebSocket } = globalThis;
  installed = hasModule;
  listeners.clear();
  calls.length = 0;
  StandardSocket.made.length = 0;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { product } });
  Object.assign(globalThis, { WebSocket: StandardSocket });
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigator });
    Object.assign(globalThis, { WebSocket });
  });
  const file = require.resolve('@farmslot/mobile-websocket');
  delete require.cache[file];
  return require(file) as typeof import('@farmslot/mobile-websocket');
}

test('Node, web and an older native build use the standard socket', async (t) => {
  for (const [product, hasModule] of [
    [undefined, true],
    ['Gecko', true],
    ['ReactNative', false],
  ] as const) {
    const { openGatewaySocket, isCompressedWebSocketAvailable } = await load(t, product, hasModule);
    assert.equal(isCompressedWebSocketAvailable(), false);
    assert.ok(openGatewaySocket('ws://gateway/ws') instanceof StandardSocket);
    assert.deepEqual(calls, []);
  }
});

test('the native socket delivers in order, forwards a close code exactly and then stays silent', async (t) => {
  const { openGatewaySocket } = await load(t, 'ReactNative', true);
  const seen: unknown[] = [];
  const socket = openGatewaySocket('wss://gateway/ws');
  const other = openGatewaySocket('wss://gateway/ws');
  other.onmessage = () => seen.push('other');
  socket.onopen = () => seen.push(['open', socket.extensions]);
  socket.onmessage = (event) => seen.push(['message', event.data]);
  socket.onerror = () => seen.push('error');
  socket.onclose = (event) => seen.push(['close', event.code, event.reason]);
  const id = calls[0]![1] as number;
  assert.deepEqual(calls[0], ['connect', id, 'wss://gateway/ws']);
  assert.throws(() => socket.send('early'), /connecting/);
  emit('onOpen', { id, extensions: 'permessage-deflate' });
  assert.equal(socket.readyState, 1);
  socket.send('hello');
  assert.deepEqual(calls.at(-1), ['send', id, 'hello']);
  accepts = false;
  assert.throws(() => socket.send('refused'), /before the message was sent/);
  accepts = true;
  emit('onMessage', { id, data: 'one' });
  emit('onClose', { id, code: 1008, reason: 'access ended', error: '', blocked: false });
  emit('onMessage', { id, data: 'late' });
  emit('onClose', { id, code: 1006, reason: '', error: 'again', blocked: false });
  assert.equal(socket.readyState, 3);
  assert.deepEqual(seen, [
    ['open', 'permessage-deflate'],
    ['message', 'one'],
    ['close', 1008, 'access ended'],
  ]);
});

test('a local close waits for its event; a failure reports an error first', async (t) => {
  const { openGatewaySocket } = await load(t, 'ReactNative', true);
  const seen: unknown[] = [];
  const closing = openGatewaySocket('ws://127.0.0.1/ws');
  closing.onclose = (event) => seen.push(event.code);
  const first = calls.at(-1)![1] as number;
  closing.close();
  closing.close();
  assert.equal(calls.filter(([name]) => name === 'close').length, 1);
  assert.deepEqual(calls.at(-1), ['close', first, 1000, '']);
  emit('onOpen', { id: first, extensions: '' });
  assert.equal(closing.readyState, 2, 'a socket being closed never opens');
  emit('onClose', { id: first, code: 1000, reason: '', error: '', blocked: false });

  const failing = openGatewaySocket('ws://127.0.0.1/ws');
  failing.onerror = () => seen.push('error');
  failing.onclose = (event) => seen.push(event.code);
  const id = calls.at(-1)![1];
  emit('onClose', { id, code: 1006, reason: '', error: 'refused', blocked: false });
  assert.deepEqual(seen, [1000, 'error', 1006]);
});

test('a URL App Transport Security blocks falls back to the standard socket', async (t) => {
  const { openGatewaySocket } = await load(t, 'ReactNative', true);
  const seen: unknown[] = [];
  const socket = openGatewaySocket('ws://gateway.example.com/ws');
  socket.onopen = () => seen.push('open');
  socket.onclose = () => seen.push('close');
  const id = calls.at(-1)![1];
  emit('onClose', { id, code: 1006, reason: '', error: 'insecure', blocked: true });
  assert.deepEqual(seen, [], 'the client never learns of the first attempt');
  const [standard] = StandardSocket.made;
  standard!.readyState = 1;
  standard!.onopen?.({ type: 'open' });
  assert.equal(socket.readyState, 1);
  socket.send('hello');
  assert.deepEqual(standard!.sent, ['hello']);
  socket.close();
  assert.equal(standard!.readyState, 3);
  assert.deepEqual(seen, ['open']);
});

test('a video socket needs native sinks, names itself, and never switches sockets', async (t) => {
  const { openVideoSocket } = await load(t, 'ReactNative', true);
  assert.equal(openVideoSocket('wss://gateway/ws'), null);
  Object.assign(nativeModule, { binarySinks: true });
  t.after(() => Object.assign(nativeModule, { binarySinks: undefined }));
  const seen: string[] = [];
  const socket = openVideoSocket('ws://named-host/ws');
  assert.ok(socket);
  assert.equal(calls[0]?.[1], socket.sourceId);
  socket.onblocked = () => seen.push('blocked');
  socket.onclose = () => seen.push('closed');
  socket.onerror = () => seen.push('error');
  emit('onClose', { id: socket.sourceId, code: 1006, reason: '', error: 'ATS', blocked: true });
  assert.deepEqual(seen, ['blocked']);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(StandardSocket.made, []);

  const open = openVideoSocket('wss://gateway/ws');
  assert.ok(open);
  open.onmessage = ({ data }) => seen.push(data);
  emit('onOpen', { id: open.sourceId, extensions: '' });
  emit('onMessage', { id: open.sourceId, data: 'text' });
  assert.deepEqual(seen, ['blocked', 'text']);
});
