import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';

import { WebSocketServer } from 'ws';

import {
  type DeviceVideoPlayer,
  type NativePlayerEvents,
  NativePlayerFailure,
} from '@farmslot/mobile-device-video';
import type { VideoSocket } from '@farmslot/mobile-websocket';
import { Methods, type RequestFrame, type ScreenStreamTier } from '@farmslot/protocol';

import { gatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';

import { DeviceLiveSession, type DeviceLiveState } from './device-live-session';
import type { NativeVideo } from './device-player';
import { ThermalCap } from './thermal-cap';

const target = { slotId: 'app-1', resourceId: 'ios-sim' };
const headers = gatewayHttpAuthHeaders({ token: 'stream-secret' });
const PICTURE = { captureGen: 1, geomGen: 1, geometryTrusted: true, width: 498, height: 1080 };

/** The JavaScript face of the player; the native halves have their own tests. */
class ScriptedPlayer implements DeviceVideoPlayer {
  armed: number[] = [];
  released = 0;
  private readonly listeners: Partial<NativePlayerEvents> = {};
  addListener<Name extends keyof NativePlayerEvents>(
    name: Name,
    listener: NativePlayerEvents[Name],
  ) {
    this.listeners[name] = listener;
    return { remove: () => delete this.listeners[name] };
  }
  arm(resourceIndex: number) {
    this.armed.push(resourceIndex);
  }
  release() {
    this.released++;
  }
  send<Name extends keyof NativePlayerEvents>(
    name: Name,
    ...args: Parameters<NativePlayerEvents[Name]>
  ) {
    const listener = this.listeners[name];
    assert.ok(listener, `nobody listens to ${name}`);
    Reflect.apply(listener, undefined, args);
  }
}

async function until(done: () => boolean): Promise<void> {
  const end = Date.now() + 3_000;
  while (!done()) {
    assert.ok(Date.now() < end, 'timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A session on a real socket to a server that speaks the gateway's protocol. */
async function begin(
  t: TestContext,
  options: { protocolVersion?: number; tier?: ScreenStreamTier; native?: NativeVideo } = {},
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const requests: RequestFrame[] = [];
  server.on('connection', (socket) =>
    socket.on('message', (data) => {
      const { id, method, params } = JSON.parse(String(data)) as RequestFrame;
      requests.push({ type: 'req', id, method, params });
      const payload =
        method === Methods.STREAM_SUBSCRIBE
          ? {
              ok: true,
              resourceIndex: 4,
              protocolVersion: options.protocolVersion ?? 2,
              effectiveTier: (params as { tier: ScreenStreamTier }).tier,
            }
          : { ok: true };
      socket.send(JSON.stringify({ type: 'res', id, ok: true, payload }));
    }),
  );
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `ws://127.0.0.1:${address.port}`;
  const player = new ScriptedPlayer();
  let socket: VideoSocket | undefined;
  const states: DeviceLiveState[] = [];
  const session = new DeviceLiveSession({
    url,
    headers,
    authenticate: (send) => send({ token: 'stream-secret' }),
    target,
    tier: options.tier ?? 'focus',
    native: options.native ?? {
      openSocket: (address) =>
        (socket = Object.assign(new WebSocket(address), { sourceId: 9, onblocked: null })),
      createPlayer: (sourceId) => {
        assert.equal(sourceId, 9);
        return player;
      },
    },
    inject: () => {},
    onChange: (state) => states.push(state),
  });
  t.after(() => {
    session.close();
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const sent = (method: string) => requests.filter((request) => request.method === method);
  return {
    session,
    player,
    server,
    states,
    now: () => states.at(-1)!,
    socket: () => socket!,
    sent,
    tiers: () =>
      sent(Methods.STREAM_SUBSCRIBE).map(({ params }) => (params as { tier: string }).tier),
  };
}
type Attempt = Awaited<ReturnType<typeof begin>>;

async function live(attempt: Attempt) {
  await until(() => attempt.player.armed.length === 1);
  attempt.player.send('painted', PICTURE);
  assert.equal(attempt.now().phase, 'live');
}

test('a native attempt arms the named stream, then follows the player', async (t) => {
  const attempt = await begin(t);
  await live(attempt);
  assert.deepEqual(attempt.player.armed, [4]);
  assert.deepEqual(attempt.now().painted, PICTURE);
  assert.equal(attempt.now().player, 'native');

  attempt.player.send('inputSuspended');
  assert.equal(attempt.now().inputSuspended, true);
  const rotated = { ...PICTURE, geomGen: 2, width: 1080, height: 498 };
  attempt.player.send('painted', rotated);
  assert.equal(attempt.now().inputSuspended, false);
  assert.deepEqual(attempt.now().painted, rotated);

  attempt.player.send('needKeyframe');
  await until(() => attempt.sent(Methods.STREAM_REQUEST_IDR).length === 1);
  attempt.session.close();
  assert.equal(attempt.player.released, 1);
});

test('the WebView takes over with the reason when only the native player fails', async (t) => {
  const refused = async (fail: (attempt: Attempt) => void, reason: RegExp) => {
    const attempt = await begin(t);
    await live(attempt);
    fail(attempt);
    assert.equal(attempt.now().phase, 'starting');
    assert.equal(attempt.now().player, 'webview');
    assert.match(attempt.now().nativeRefused ?? '', reason);
    assert.equal(attempt.now().nativePlayer, undefined);
    assert.equal(attempt.player.released, 1);
    // Late events and the old socket's end belong to the attempt that is over.
    attempt.player.send('painted', PICTURE);
    await until(() => attempt.socket().readyState === 3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(attempt.now().phase, 'starting');
    // The page starts the stream again, on a socket of its own.
    attempt.session.playerMessage(JSON.stringify({ type: 'ready', supported: true }));
    await until(() => attempt.sent(Methods.STREAM_SUBSCRIBE).length === 2);
    attempt.session.playerMessage(JSON.stringify({ type: 'painted', ...PICTURE }));
    assert.equal(attempt.now().phase, 'live');
    assert.match(attempt.now().nativeRefused ?? '', reason);
  };
  const end = (code: number, message: string) => (attempt: Attempt) =>
    attempt.player.send('decodeError', { code, message });
  await refused((attempt) => {
    for (let error = 0; error < 3; error++) end(-12909, 'bad data')(attempt);
  }, /bad data/);
  await refused(end(NativePlayerFailure.nothingPainted, 'no picture'), /no picture/);
  await refused(end(NativePlayerFailure.unconfirmedPicture, 'not confirmed'), /not confirmed/);
  await refused((attempt) => attempt.socket().onblocked?.(), /only the web player/);
});

test('two decode errors do not end a native attempt', async (t) => {
  const attempt = await begin(t);
  await live(attempt);
  for (let error = 0; error < 2; error++)
    attempt.player.send('decodeError', { code: -12909, message: 'bad data' });
  assert.equal(attempt.now().player, 'native');
  assert.equal(attempt.now().phase, 'live');
});

test('without a native player or socket the WebView starts at once and says why', async (t) => {
  const missing = await begin(t, { native: { unavailable: 'too old' } });
  assert.equal(missing.now().player, 'webview');
  assert.equal(missing.now().nativeRefused, 'too old');
  const socketless = await begin(t, {
    native: { openSocket: () => null, createPlayer: () => assert.fail() },
  });
  assert.match(socketless.now().nativeRefused ?? '', /no native video socket/);
});

test('a socket that cannot be made ends in snapshots, not in an exception', async (t) => {
  const throws = () => {
    throw new Error('bad address');
  };
  const native = await begin(t, { native: { openSocket: throws, createPlayer: throws } });
  assert.equal(native.now().phase, 'snapshot');
  assert.equal(native.now().reason, 'bad address');

  const states: DeviceLiveState[] = [];
  const web = new DeviceLiveSession({
    url: 'not a url',
    headers,
    authenticate: (send) => send({ token: 'stream-secret' }),
    target,
    tier: 'grid',
    inject: () => {},
    onChange: (state) => states.push(state),
  });
  web.playerMessage(JSON.stringify({ type: 'ready', supported: true }));
  assert.equal(states.at(-1)?.phase, 'snapshot');
});

test('snapshots follow when another decoder would not help', async (t) => {
  const ends = async (fail: (attempt: Attempt) => void, reason: RegExp) => {
    const attempt = await begin(t);
    await live(attempt);
    fail(attempt);
    await until(() => attempt.now().phase === 'snapshot');
    assert.match(attempt.now().reason ?? '', reason);
    assert.equal(attempt.player.released, 1);
  };
  await ends(({ server }) => server.clients.forEach((client) => client.terminate()), /closed/);
  await ends(
    ({ player }) =>
      player.send('decodeError', { code: NativePlayerFailure.truncatedMessage, message: 'cut' }),
    /cut/,
  );
  await ends(({ player }) => player.send('thermal', 'critical'), /too hot/);
  const old = await begin(t, { protocolVersion: 1 });
  await until(() => old.now().phase === 'snapshot');
  assert.match(old.now().reason ?? '', /older video format/);
});

test('a hot phone asks for grid through the live stream, and the choice survives', async (t) => {
  const attempt = await begin(t);
  await live(attempt);
  attempt.session.setTouching(true);
  attempt.player.send('thermal', 'serious');
  attempt.session.setTouching(false);
  await until(() => attempt.tiers().length === 2);
  attempt.session.setTier('grid');
  attempt.session.setTier('focus');
  assert.deepEqual(attempt.tiers(), ['focus', 'grid']);
  assert.deepEqual(attempt.player.armed, [4], 'a new tier does not arm the player again');
  assert.equal(attempt.now().phase, 'live');
});

test('the thermal cap waits for the finger, gives up on a held focus, and lifts once cool', async () => {
  const seen: string[] = [];
  const cap = new ThermalCap({
    onChange: () => seen.push(cap.limit('focus')),
    onTooHot: (reason) => seen.push(reason),
    stillFocusMs: 20,
    coolMs: 40,
  });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  cap.setEffective('focus');
  cap.setTouching(true);
  cap.thermal('serious');
  cap.thermal('nominal');
  cap.setTouching(false);
  assert.deepEqual(seen, [], 'cool again before the finger lifted');
  cap.setTouching(true);
  cap.thermal('serious');
  await pause(30);
  assert.deepEqual(seen, []);
  cap.setTouching(false);
  assert.deepEqual(seen, ['grid']);
  cap.setEffective('grid');
  await pause(30);
  assert.deepEqual(seen, ['grid']);
  cap.thermal('nominal');
  cap.thermal('serious');
  await pause(50);
  assert.deepEqual(seen, ['grid']);
  cap.thermal('nominal');
  await pause(50);
  assert.deepEqual(seen, ['grid', 'focus']);
  cap.setEffective('focus');
  cap.thermal('serious');
  await pause(30);
  assert.match(seen.at(-1) ?? '', /another viewer/);
  cap.stop();
});
