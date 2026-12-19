import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

const gatewayRequests: Array<{ method: string; params: unknown }> = [];
let customRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
const binaryListeners = new Set<(buf: ArrayBuffer) => void>();
const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
const decodeCalls: Array<{ data: Uint8Array; timestampUs: number; keyFrame: boolean }> = [];

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: unknown) => {
        gatewayRequests.push({ method, params });
        if (customRequestHandler) {
          return customRequestHandler(method, params);
        }
        return { ok: true, resourceIndex: 0 };
      },
      onBinary: (cb: (buf: ArrayBuffer) => void) => {
        binaryListeners.add(cb);
        return () => binaryListeners.delete(cb);
      },
      subscribe: (event: string, cb: (payload: unknown) => void) => {
        const set = eventListeners.get(event) ?? new Set();
        set.add(cb);
        eventListeners.set(event, set);
        return () => set.delete(cb);
      },
    },
  },
});

mock.module('./h264-decoder.js', {
  namedExports: {
    H264Decoder: class MockH264Decoder {
      static isSupported() {
        return true;
      }
      stats = { decodedFrames: 0, droppedDeltas: 0, decoderErrors: 0, decoderConfigs: 0 };
      decode(data: Uint8Array, timestampUs: number, keyFrame: boolean) {
        decodeCalls.push({ data, timestampUs, keyFrame });
      }
      close() {}
    },
  },
});

const { StreamFeed } = await import('./stream-feed.js');
const { encodeStreamFrame } = await import('./binary-codec.js');
const { PaintedFrameTracker } = await import('./painted-frame.js');

function createStreamFeedFixture(overrides: Record<string, unknown> = {}) {
  const feed = Object.create(StreamFeed.prototype) as Record<string, unknown>;
  const fields: Record<string, unknown> = {
    slotId: 'slot-1',
    platform: 'ios',
    resourceId: 'ios-sim',
    resourceIndex: -1,
    mockSource: undefined,
    paused: false,
    tier: 'grid',
    chromeless: false,
    _painted: new PaintedFrameTracker(),
    _effectiveTier: null,
    _protocolVersion: null,
    _ttffMs: null,
    _subscribeStartedAt: 0,
    _unsubTierChanged: null,
    _width: 0,
    _height: 0,
    _fps: 0,
    _frameCount: 0,
    _error: '',
    _infoNotice: '',
    _decoder: null,
    _canvas: null,
    _ctx: null,
    _resizeObserver: null,
    _pendingFrame: null,
    _rafId: 0,
    _instanceId: 1,
    _fpsTimestamps: [],
    _fpsInterval: null,
    _boundOnChunk: null,
    _unsubBinary: null,
    _subscribed: false,
    _subscriptionReady: false,
    _retryTimer: null,
    _supported: true,
    _firstUpdateComplete: false,
    _disposed: false,
    _subscribeGeneration: 0,
    _subscribedTarget: null,
    _subscribedCoord: null,
    shadowRoot: { querySelector: () => null },
    dispatchEvent: () => true,
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(feed, key, { value, writable: true, configurable: true });
  }
  return feed;
}

test('stream-feed renders standby Stream control when paused before any frame', () => {
  const feed = createStreamFeedFixture({ paused: true, _frameCount: 0 });
  const rendered = litText((Reflect.get(feed, 'render') as (this: unknown) => unknown).call(feed));

  assert.match(rendered, /Stream paused/);
  assert.match(rendered, /standby-play-btn/);
  assert.doesNotMatch(rendered, /Subscribing\.\.\./);
});

test('stream-feed renders Resume when paused after frames were received and Pause when active', () => {
  const pausedWithFrames = createStreamFeedFixture({ paused: true, _frameCount: 12 });
  const pausedRendered = litText(
    (Reflect.get(pausedWithFrames, 'render') as (this: unknown) => unknown).call(pausedWithFrames),
  );
  assert.match(pausedRendered, /Resume/);

  const active = createStreamFeedFixture({ paused: false, _frameCount: 0 });
  const activeRendered = litText(
    (Reflect.get(active, 'render') as (this: unknown) => unknown).call(active),
  );
  assert.match(activeRendered, /Pause/);
  assert.match(activeRendered, /Subscribing\.\.\./);
});

test('stream-feed does not subscribe on firstUpdated when starting paused, and subscribes/unsubscribes when paused changes', async () => {
  gatewayRequests.length = 0;
  const feed = createStreamFeedFixture({
    paused: true,
    _startFpsCounter: () => undefined,
    _setupResizeObserver: () => undefined,
  });

  (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
  (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
    feed,
    new Map([
      ['slotId', undefined],
      ['paused', undefined],
    ]),
  );

  assert.equal(gatewayRequests.length, 0);

  // Resume via parent prop change -> subscribes once
  feed.paused = false;
  (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
    feed,
    new Map([['paused', true]]),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(gatewayRequests.length, 1);
  assert.equal(gatewayRequests[0]!.method, Methods.STREAM_SUBSCRIBE);

  // Pause via parent prop change -> unsubscribes once
  feed.paused = true;
  (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
    feed,
    new Map([['paused', false]]),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(gatewayRequests.length, 2);
  assert.equal(gatewayRequests[1]!.method, Methods.STREAM_UNSUBSCRIBE);
});

test('stream-feed _togglePause flips paused and dispatches stream-pause-change event', () => {
  const events: Array<CustomEvent> = [];
  const feed = createStreamFeedFixture({
    paused: true,
    dispatchEvent: (event: CustomEvent) => {
      events.push(event);
      return true;
    },
  });

  (Reflect.get(feed, '_togglePause') as (this: unknown) => void).call(feed);

  assert.equal(feed.paused, false);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, 'stream-pause-change');
  assert.deepEqual(events[0]!.detail, {
    paused: false,
    slotId: 'slot-1',
    resourceId: 'ios-sim',
  });
});

test('stream-feed serializes stream.unsubscribe after pending stream.subscribe resolves on pause', async () => {
  gatewayRequests.length = 0;
  let resolveSubscribe!: (value: unknown) => void;
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return new Promise((resolve) => {
        resolveSubscribe = resolve;
      });
    }
    return Promise.resolve({ ok: true });
  };

  try {
    const feed = createStreamFeedFixture({
      paused: false,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['slotId', undefined]]),
    );

    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0]!.method, Methods.STREAM_SUBSCRIBE);

    // Pause while stream.subscribe is still in flight -> queued behind subscribe
    feed.paused = true;
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['paused', false]]),
    );
    assert.equal(gatewayRequests.length, 1);

    // Pending stream.subscribe resolves late -> queued unsubscribe fires immediately afterwards
    resolveSubscribe({ ok: true, resourceIndex: 4 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(gatewayRequests.length, 2);
    assert.equal(gatewayRequests[1]!.method, Methods.STREAM_UNSUBSCRIBE);
    assert.deepEqual(gatewayRequests[1]!.params, {
      slotId: 'slot-1',
      platform: 'ios',
      resourceId: 'ios-sim',
    });
    assert.equal(feed._subscriptionReady, false);
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed serializes stream.unsubscribe after pending stream.subscribe resolves on disconnect', async () => {
  gatewayRequests.length = 0;
  let resolveSubscribe!: (value: unknown) => void;
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return new Promise((resolve) => {
        resolveSubscribe = resolve;
      });
    }
    return Promise.resolve({ ok: true });
  };

  try {
    const feed = createStreamFeedFixture({
      paused: false,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    (Reflect.get(feed, '_dispose') as (this: unknown) => void).call(feed);

    assert.equal(gatewayRequests.length, 1);

    resolveSubscribe({ ok: true, resourceIndex: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(gatewayRequests.length, 2);
    assert.equal(gatewayRequests[1]!.method, Methods.STREAM_UNSUBSCRIBE);
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed does not tear down an active resumed subscription when an older subscribe for the same target resolves late', async () => {
  gatewayRequests.length = 0;
  const resolvers: Array<(value: unknown) => void> = [];
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    }
    return Promise.resolve({ ok: true });
  };

  try {
    const feed = createStreamFeedFixture({
      paused: false,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['slotId', undefined]]),
    );

    // Pause then immediately resume the same target before first subscribe resolves
    feed.paused = true;
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['paused', false]]),
    );
    feed.paused = false;
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['paused', true]]),
    );

    // Only sub #1 is in flight; sub #2 waits serialized behind it
    assert.equal(resolvers.length, 1);
    assert.equal(gatewayRequests.length, 1);

    // First subscribe resolves late -> stale unsubscribe is skipped, sub #2 starts cleanly
    resolvers[0]!({ ok: true, resourceIndex: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(resolvers.length, 2);
    assert.deepEqual(
      gatewayRequests.map((r) => r.method),
      [Methods.STREAM_SUBSCRIBE, Methods.STREAM_SUBSCRIBE],
    );
    assert.equal(feed._subscriptionReady, false);

    // Second subscribe resolves -> becomes ready
    resolvers[1]!({ ok: true, resourceIndex: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(gatewayRequests.length, 2);
    assert.equal(feed._subscriptionReady, true);
    assert.equal(feed.resourceIndex, 2);
  } finally {
    customRequestHandler = null;
  }
});

test('late subscribe settlement from an unmounted stream-feed instance does not unsubscribe a newly mounted instance for the same feed', async () => {
  gatewayRequests.length = 0;
  const resolvers: Array<(value: unknown) => void> = [];
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    }
    return Promise.resolve({ ok: true });
  };

  try {
    const feedA = createStreamFeedFixture({
      paused: false,
      _instanceId: 10,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });
    const feedB = createStreamFeedFixture({
      paused: false,
      _instanceId: 11,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    // Instance A mounts and begins subscribing
    (Reflect.get(feedA, 'firstUpdated') as (this: unknown) => void).call(feedA);
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0]!.method, Methods.STREAM_SUBSCRIBE);

    // Instance A unmounts while its subscribe is still pending, and instance B mounts for the same feed
    (Reflect.get(feedA, '_dispose') as (this: unknown) => void).call(feedA);
    (Reflect.get(feedB, 'firstUpdated') as (this: unknown) => void).call(feedB);

    // A's subscribe settles -> A must NOT send stream.unsubscribe against B's active ownership
    resolvers[0]!({ ok: true, resourceIndex: 3 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(feedA._subscriptionReady, false);
    assert.equal(resolvers.length, 2);
    assert.deepEqual(
      gatewayRequests.map((r) => r.method),
      [Methods.STREAM_SUBSCRIBE, Methods.STREAM_SUBSCRIBE],
    );

    // B's subscribe settles -> B becomes active and ready with zero unsubscribe sent
    resolvers[1]!({ ok: true, resourceIndex: 5 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(feedB._subscriptionReady, true);
    assert.equal(feedB.resourceIndex, 5);
    assert.deepEqual(
      gatewayRequests.map((r) => r.method),
      [Methods.STREAM_SUBSCRIBE, Methods.STREAM_SUBSCRIBE],
    );
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed renders muted headless info notice instead of red error when browser runs in headless mode', async () => {
  gatewayRequests.length = 0;
  const headlessMsg = 'Browser is running in headless mode (no desktop window to capture)';
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return Promise.reject(new Error(headlessMsg));
    }
    return Promise.resolve({ ok: true });
  };

  try {
    const feed = createStreamFeedFixture({
      slotId: 'macpro-audiolab-1',
      platform: 'chrome-extension',
      resourceId: 'browser',
      paused: false,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(feed._error, '');
    assert.equal(feed._infoNotice, headlessMsg);
    const rendered = litText(
      (Reflect.get(feed, 'render') as (this: unknown) => unknown).call(feed),
    );
    assert.match(rendered, /stream-headless-notice/);
    assert.match(rendered, /Headless browser/);
    assert.match(rendered, /Browser is running in headless mode/);
    assert.doesNotMatch(rendered, /error-msg/);
    assert.doesNotMatch(rendered, /Subscribing\.\.\./);
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed renders headless notice and hides stale canvas even after prior frames were rendered', async () => {
  gatewayRequests.length = 0;
  const headlessMsg = 'Browser is running in headless mode (no desktop window to capture)';
  customRequestHandler = (method) => {
    if (method === Methods.STREAM_SUBSCRIBE) {
      return Promise.reject(new Error(headlessMsg));
    }
    return Promise.resolve({ ok: true });
  };

  try {
    // Simulate a headed browser feed that already rendered 42 frames, was paused, and resumed after
    // the browser restarted in headless mode.
    const feed = createStreamFeedFixture({
      slotId: 'macpro-audiolab-1',
      platform: 'chrome-extension',
      resourceId: 'browser',
      paused: true,
      _frameCount: 42,
      _firstUpdateComplete: true,
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });

    feed.paused = false;
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['paused', true]]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(feed._infoNotice, headlessMsg);
    const rendered = litText(
      (Reflect.get(feed, 'render') as (this: unknown) => unknown).call(feed),
    );
    assert.match(rendered, /stream-headless-notice/);
    assert.match(rendered, /Headless browser/);
    assert.match(rendered, /display:\s*none/);
    assert.doesNotMatch(rendered, /display:\s*block/);
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed subscribes with protocolVersion 2 + tier, decodes only after the response, and tracks tier events', async () => {
  gatewayRequests.length = 0;
  decodeCalls.length = 0;
  binaryListeners.clear();
  eventListeners.clear();
  let resolveSubscribe!: (value: unknown) => void;
  customRequestHandler = (method) =>
    method === Methods.STREAM_SUBSCRIBE
      ? new Promise((resolve) => {
          resolveSubscribe = resolve;
        })
      : Promise.resolve({ ok: true });
  try {
    const feed = createStreamFeedFixture({
      tier: 'focus',
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });
    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    assert.deepEqual(gatewayRequests[0]!.params, {
      slotId: 'slot-1',
      platform: 'ios',
      resourceId: 'ios-sim',
      protocolVersion: 2,
      tier: 'focus',
    });

    const keyframe = encodeStreamFrame({
      keyFrame: true,
      resourceIndex: 3,
      width: 390,
      height: 844,
      timestampMs: 42,
      payload: new Uint8Array([0, 0, 0, 1, 0x65]),
    });
    for (const listener of binaryListeners) listener(keyframe);
    assert.equal(decodeCalls.length, 0, 'no decode before the response assigns resourceIndex');

    resolveSubscribe({
      ok: true,
      resourceIndex: 3,
      protocolVersion: 2,
      requestedTier: 'focus',
      effectiveTier: 'focus',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const listener of binaryListeners) listener(keyframe);
    assert.equal(decodeCalls.length, 1);
    assert.equal(decodeCalls[0]!.timestampUs, 42_000, 'v1 ms offsets are fed as µs');

    for (const listener of eventListeners.get('stream.tierChanged') ?? []) {
      listener({
        slotId: 'other',
        resourceId: 'ios-sim',
        requestedTier: 'focus',
        effectiveTier: 'grid',
      });
      listener({
        slotId: 'slot-1',
        resourceId: 'ios-sim',
        requestedTier: 'focus',
        effectiveTier: 'grid',
      });
    }
    const stats = Reflect.get(feed, 'streamStats') as Record<string, unknown>;
    assert.deepEqual(Object.keys(stats).sort(), [
      'decodedFrames',
      'decoderConfigs',
      'decoderErrors',
      'droppedDeltas',
      'effectiveTier',
      'lastHeight',
      'lastWidth',
      'presentedFps',
      'presentedFrames',
      'protocolVersion',
      'ttffMs',
    ]);
    assert.equal(stats.effectiveTier, 'grid');
    assert.equal(stats.protocolVersion, 2);

    (Reflect.get(feed, '_dispose') as (this: unknown) => void).call(feed);
    assert.equal(binaryListeners.size, 0);
    assert.equal(eventListeners.get('stream.tierChanged')?.size, 0);
  } finally {
    customRequestHandler = null;
  }
});

test('stream-feed tier change re-subscribes in place and adopts the resourceIndex from the response', async () => {
  gatewayRequests.length = 0;
  let nextIndex = 4;
  customRequestHandler = (method) =>
    Promise.resolve(
      method === Methods.STREAM_SUBSCRIBE
        ? { ok: true, resourceIndex: nextIndex, protocolVersion: 2, effectiveTier: 'focus' }
        : { ok: true },
    );
  try {
    const feed = createStreamFeedFixture({
      _startFpsCounter: () => undefined,
      _setupResizeObserver: () => undefined,
    });
    (Reflect.get(feed, 'firstUpdated') as (this: unknown) => void).call(feed);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(feed.resourceIndex, 4);

    nextIndex = 6;
    feed.tier = 'focus';
    feed._firstUpdateComplete = true;
    (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
      feed,
      new Map([['tier', 'grid']]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      gatewayRequests.map((r) => r.method),
      [Methods.STREAM_SUBSCRIBE, Methods.STREAM_SUBSCRIBE],
      'no stream.unsubscribe on a tier change',
    );
    assert.equal((gatewayRequests[1]!.params as { tier: string }).tier, 'focus');
    assert.equal(feed.resourceIndex, 6);
    (Reflect.get(feed, '_dispose') as (this: unknown) => void).call(feed);
  } finally {
    customRequestHandler = null;
  }
});
