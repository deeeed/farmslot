import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { Methods } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

const gatewayRequests: Array<{ method: string; params: unknown }> = [];

mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: unknown) => {
        gatewayRequests.push({ method, params });
        return { ok: true, resourceIndex: 0 };
      },
      onBinary: () => () => undefined,
    },
  },
});

mock.module('./h264-decoder.js', {
  namedExports: {
    H264Decoder: class MockH264Decoder {
      static isSupported() {
        return true;
      }
      decode() {}
      close() {}
    },
  },
});

const { StreamFeed } = await import('./stream-feed.js');

function createStreamFeedFixture(overrides: Record<string, unknown> = {}) {
  const feed = Object.create(StreamFeed.prototype) as Record<string, unknown>;
  const fields: Record<string, unknown> = {
    slotId: 'slot-1',
    platform: 'ios',
    resourceId: 'ios-sim',
    resourceIndex: -1,
    mockSource: undefined,
    paused: false,
    _width: 0,
    _height: 0,
    _fps: 0,
    _frameCount: 0,
    _error: '',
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
    _subscribeGeneration: 0,
    _subscribedTarget: null,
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

test('stream-feed does not subscribe on firstUpdated when starting paused, and subscribes/unsubscribes when paused changes', () => {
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

  assert.equal(gatewayRequests.length, 1);
  assert.equal(gatewayRequests[0]!.method, Methods.STREAM_SUBSCRIBE);

  // Pause via parent prop change -> unsubscribes once
  feed.paused = true;
  (Reflect.get(feed, 'updated') as (this: unknown, changed: Map<string, unknown>) => void).call(
    feed,
    new Map([['paused', false]]),
  );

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
