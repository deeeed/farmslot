import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  decodeStreamFrameV2,
  type NodeFrameV2,
  type StreamTierChangedPayload,
} from '@farmslot/protocol';

import type { ScreenFrameHandler } from './screen-session.js';

type MockSlot = {
  slot: string;
  platform: string;
  currentRunId?: string | null;
};

type SentNodeRequest = {
  method: string;
  params: Record<string, unknown>;
};

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Uint8Array[] = [];
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
}

const nodeSocket = { id: 'macpro-node-socket' };
let mockFleet: { slots: MockSlot[] } | null = null;
let mockLocality: { machine: string; isLocal: boolean } = { machine: 'macpro', isLocal: true };
let mockNode: { machine: string; ws: unknown; resolvesSimulatorViewer?: true } | undefined = {
  machine: 'macpro',
  ws: nodeSocket,
};
let mockNodeProtocolVersion = 2;
let mockIdrSupported = true;
let mockSlotVars: {
  remoteRepo: string;
  projectName: string;
  resourceVars: Record<string, string>;
} = {
  remoteRepo: '/Users/deeeed/repos/audiolab-1',
  projectName: 'audiolab-farm',
  resourceVars: { cdp_port: '9301' },
};
let mockRuntimeDir = '.farmslot-runtime';
let mockStreamInfoByCall: Array<{ slotId: string; resourceId?: string }> = [];
let onResolveStream: (() => void) | undefined;
let mockStreamInfoResult = {
  iosWindowName: 'audiolab-1',
  androidSerial: '49011FDKD0012X',
  browserPid: null as number | null,
};
let mockExecStdout = '54321\n';
const sentRequests: SentNodeRequest[] = [];

const realConfig = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    loadSlotVars: async () => mockSlotVars,
    loadProjectVars: async () => ({ runtimeDir: mockRuntimeDir }),
  },
});

const realRegistry = await import('../fleet/machine-registry.js');
mock.module('../fleet/machine-registry.js', {
  namedExports: {
    ...realRegistry,
    getNode: () => mockNode,
  },
});

const realNodeLinkPolicy = await import('../fleet/node-link-policy.js');
mock.module('../fleet/node-link-policy.js', {
  namedExports: {
    ...realNodeLinkPolicy,
    usesNodeLink: () => false,
  },
});

const realNodeRpc = await import('../fleet/node-rpc.js');
mock.module('../fleet/node-rpc.js', {
  namedExports: {
    ...realNodeRpc,
    getSlotLocality: async () => mockLocality,
    sendNodeRequest: async (_node: unknown, method: string, params: Record<string, unknown>) => {
      sentRequests.push({ method, params });
      if (method === 'exec') {
        return { stdout: mockExecStdout, exitCode: 0 };
      }
      if (method === 'screen.subscribe' && mockNodeProtocolVersion === 2) {
        return {
          ok: true,
          protocolVersion: 2,
          requestedTier: params.tier,
          effectiveTier: params.tier,
          captureGen: 7,
          geomGen: 1,
          width: 390,
          height: 844,
          geometryTrusted: true,
        };
      }
      if (method === 'screen.requestIdr') {
        return mockIdrSupported
          ? { ok: true, supported: true }
          : { ok: true, supported: false, reason: 'passive-control-disabled' };
      }
      return { ok: true };
    },
  },
});

const realResourceManager = await import('../fleet/resource-manager.js');
mock.module('../fleet/resource-manager.js', {
  namedExports: {
    ...realResourceManager,
    getActiveResource: () => undefined,
    onResourceRelaunched: () => () => {},
    resolveSlotResources: async () => [],
    clearResourceStreamState: () => {},
  },
});

const realState = await import('../fleet/state.js');
mock.module('../fleet/state.js', {
  namedExports: {
    ...realState,
    getCachedFleet: () => mockFleet,
  },
});

const realStreamResolve = await import('../methods/stream-resolve.js');
mock.module('../methods/stream-resolve.js', {
  namedExports: {
    ...realStreamResolve,
    resolveBrowserPid: async () => null,
    resolveSlotStreamAsync: async (slotId: string, resourceId?: string) => {
      mockStreamInfoByCall.push({ slotId, resourceId });
      onResolveStream?.();
      return mockStreamInfoResult;
    },
  },
});

const {
  admitScreenSubscription,
  hasScreenSession,
  ingestNodeFrame,
  ingestNodeFrameV2,
  requestViewerKeyframe,
  resolveCapturePlatform,
  subscribeScreen,
  unsubscribeScreen,
} = await import('./screen-session.js');
const { activateStreamSubscription, subscribeStreamFeed } =
  await import('../server/routes/stream.js');
const { bindSlotCheckouts } = await import('../fleet/slot-storage.js');
const { streamUnsubscribe } = await import('../methods/stream-feed.js');

function placeSlots(machine: string, slots: MockSlot[]): void {
  bindSlotCheckouts([
    {
      machine,
      project: 'fixture',
      platform: 'ios',
      os: 'macos',
      host: machine,
      sshUser: 'fixture',
      slots: slots.map(({ slot }) => ({
        id: slot,
        enabled: true,
        mode: 'dispatch' as const,
        project: 'fixture',
        repo: `/fixture/${slot}`,
        session: slot,
      })),
    },
  ]);
}

function resetMocks(slots: MockSlot[]): void {
  placeSlots('macpro', slots);
  sentRequests.length = 0;
  mockStreamInfoByCall = [];
  mockFleet = { slots };
  mockLocality = { machine: 'macpro', isLocal: true };
  mockNode = { machine: 'macpro', ws: nodeSocket };
  mockNodeProtocolVersion = 2;
  mockIdrSupported = true;
  mockStreamInfoResult = { iosWindowName: 'audiolab-1', androidSerial: '', browserPid: null };
}

function requests(method: string): Array<Record<string, unknown>> {
  return sentRequests.filter((req) => req.method === method).map((req) => req.params);
}

function nodeFrame(frameKey: string, keyFrame: boolean, seq: number): NodeFrameV2 {
  return {
    frameKey,
    payload: new Uint8Array([0x65, seq]),
    keyFrame,
    discontinuity: false,
    geometryTrusted: true,
    captureGen: 7,
    geomGen: 1,
    seq,
    width: 390,
    height: 844,
    capturePtsUs: 5_000_000 + seq,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('resolveCapturePlatform derives effective capture platform from resourceId when platformOverride is unset', () => {
  assert.equal(resolveCapturePlatform('ios', undefined, 'browser'), 'web');
  assert.equal(resolveCapturePlatform('ios', undefined, 'browser-cdp'), 'web');
  assert.equal(
    resolveCapturePlatform('chrome-extension', undefined, 'browser'),
    'chrome-extension',
  );
  assert.equal(
    resolveCapturePlatform('chrome-extension', undefined, 'browser-cdp'),
    'chrome-extension',
  );
  assert.equal(resolveCapturePlatform('web', undefined, 'ios-sim'), 'ios');
  assert.equal(resolveCapturePlatform('ios', undefined, 'android-device'), 'android');
  assert.equal(resolveCapturePlatform('ios', undefined, 'android-emu'), 'android');
  assert.equal(resolveCapturePlatform('ios', 'android', 'browser'), 'android');
  assert.equal(resolveCapturePlatform('ios', undefined, undefined), 'ios');
});

test('multi-resource ios slot subscribing to resourceId browser resolves browser context and never sends Simulator match', async (t) => {
  resetMocks([{ slot: 'macpro-audiolab-1', platform: 'ios' }]);
  mockSlotVars = {
    remoteRepo: '/Users/deeeed/repos/audiolab-1',
    projectName: 'audiolab-farm',
    resourceVars: { cdp_port: '9301' },
  };
  mockRuntimeDir = '.farmslot-runtime';
  mockExecStdout = '54321\n';

  const ws = new FakeSocket();
  const sub = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'browser',
    ws,
    resourceIndex: 0,
  });
  t.after(() => unsubscribeScreen(sub.handler));

  assert.deepEqual(mockStreamInfoByCall, [{ slotId: 'macpro-audiolab-1', resourceId: 'browser' }]);
  const [params] = requests('screen.subscribe');
  assert.ok(params, 'expected screen.subscribe RPC');
  assert.equal(params.platform, 'web');
  assert.equal(params.resourceId, 'browser');
  assert.equal(params.frameKey, 'macpro-audiolab-1:browser');
  assert.equal(params.consumerId, 'macpro-audiolab-1:browser');
  assert.equal(params.protocolVersion, 2);
  assert.equal(params.tier, 'grid');
  assert.equal(params.maxFps, 15);
  assert.equal(params.maxSize, 720);
  assert.equal(params.browserPid, 54321);
  assert.equal(params.cdpPort, 9301);
  assert.equal(params.repo, '/Users/deeeed/repos/audiolab-1');
  assert.equal(params.runtimeDir, '.farmslot-runtime');
  assert.equal(params.windowAppName, undefined);
  assert.equal(params.iosWindowName, undefined);
  assert.equal(params.androidSerial, undefined);
});

test('an iOS subscribe leaves the viewer app to a node that resolves it', async (t) => {
  resetMocks([{ slot: 'macpro-audiolab-1', platform: 'ios' }]);
  mockNode = { machine: 'macpro', ws: nodeSocket, resolvesSimulatorViewer: true };
  const sub = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'ios-sim',
    ws: new FakeSocket(),
    resourceIndex: 0,
  });
  t.after(() => unsubscribeScreen(sub.handler));
  assert.equal(requests('screen.subscribe')[0]?.windowAppName, undefined);
});

test('a node replaced by an older one during resolution is still told the app', async (t) => {
  resetMocks([{ slot: 'macpro-audiolab-1', platform: 'ios' }]);
  mockNode = { machine: 'macpro', ws: nodeSocket, resolvesSimulatorViewer: true };
  onResolveStream = () => {
    mockNode = { machine: 'macpro', ws: nodeSocket };
  };
  t.after(() => {
    onResolveStream = undefined;
  });
  const sub = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'ios-sim',
    ws: new FakeSocket(),
    resourceIndex: 0,
  });
  t.after(() => unsubscribeScreen(sub.handler));
  assert.equal(requests('screen.subscribe')[0]?.windowAppName, 'Simulator');
});

test('ios-sim keeps the Simulator capture target on an older node; android-device passes the resolved serial', async (t) => {
  resetMocks([
    { slot: 'macpro-audiolab-1', platform: 'ios' },
    { slot: 'macpro-audiolab-4', platform: 'android' },
  ]);
  const ws = new FakeSocket();
  const ios = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 0,
  });
  mockStreamInfoResult = {
    iosWindowName: 'audiolab-4',
    androidSerial: '49011FDKD0012X',
    browserPid: null,
  };
  const android = await subscribeScreen({
    slotId: 'macpro-audiolab-4',
    resourceId: 'android-device',
    ws,
    resourceIndex: 1,
  });
  t.after(() => {
    unsubscribeScreen(ios.handler);
    unsubscribeScreen(android.handler);
  });

  const [iosParams, androidParams] = requests('screen.subscribe');
  assert.equal(iosParams?.platform, 'ios');
  assert.equal(iosParams?.frameKey, 'macpro-audiolab-1:ios-sim');
  assert.equal(iosParams?.windowAppName, 'Simulator');
  assert.equal(iosParams?.iosWindowName, 'audiolab-1');
  assert.equal(iosParams?.androidSerial, undefined);
  assert.equal(androidParams?.platform, 'android');
  assert.equal(androidParams?.frameKey, 'macpro-audiolab-4:android-device');
  assert.equal(androidParams?.androidSerial, '49011FDKD0012X');
  assert.equal(androidParams?.windowAppName, undefined);
});

test('a newer focus pane on the same socket demotes the older one, re-arbitrates its node tier, and emits stream.tierChanged', async (t) => {
  resetMocks([
    { slot: 'macpro-a', platform: 'ios' },
    { slot: 'macpro-b', platform: 'ios' },
  ]);
  const ws = new FakeSocket();
  const otherTab = new FakeSocket();
  const events: StreamTierChangedPayload[] = [];
  const notify = (payload: StreamTierChangedPayload) => events.push(payload);

  const a = await subscribeScreen({
    slotId: 'macpro-a',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 0,
    protocolVersion: 2,
    tier: 'focus',
    notifyTierChanged: notify,
  });
  // Another tab focusing its own pane is a different viewer: no cap interaction.
  const c = await subscribeScreen({
    slotId: 'macpro-b',
    resourceId: 'ios-sim',
    ws: otherTab,
    resourceIndex: 0,
    protocolVersion: 2,
    tier: 'focus',
  });
  assert.equal(events.length, 0);
  unsubscribeScreen(c.handler);
  await flush();
  sentRequests.length = 0;

  const b = await subscribeScreen({
    slotId: 'macpro-b',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 1,
    protocolVersion: 2,
    tier: 'focus',
    notifyTierChanged: notify,
  });
  t.after(() => {
    unsubscribeScreen(a.handler);
    unsubscribeScreen(b.handler);
  });
  await flush();

  assert.equal(b.effectiveTier, 'focus');
  const tiers = requests('screen.subscribe').map((p) => [p.frameKey, p.tier]);
  assert.deepEqual(tiers, [
    ['macpro-b:ios-sim', 'focus'],
    ['macpro-a:ios-sim', 'grid'],
  ]);
  assert.equal(requests('screen.unsubscribe').length, 0, 'a tier change never restarts capture');
  assert.deepEqual(events, [
    {
      slotId: 'macpro-a',
      resourceId: 'ios-sim',
      platform: 'ios',
      requestedTier: 'focus',
      effectiveTier: 'grid',
    },
  ]);
});

test('session aggregate tier is the max over viewers and is upserted on the same node consumer', async () => {
  resetMocks([{ slot: 'macpro-agg', platform: 'ios' }]);
  const gridViewer = await subscribeScreen({
    slotId: 'macpro-agg',
    resourceId: 'ios-sim',
    ws: new FakeSocket(),
    resourceIndex: 0,
    protocolVersion: 2,
  });
  const focusViewer = await subscribeScreen({
    slotId: 'macpro-agg',
    resourceId: 'ios-sim',
    ws: new FakeSocket(),
    resourceIndex: 0,
    protocolVersion: 2,
    tier: 'focus',
  });
  assert.equal(gridViewer.effectiveTier, 'grid');
  assert.equal(focusViewer.effectiveTier, 'focus');

  unsubscribeScreen(focusViewer.handler);
  await flush();
  const upserts = requests('screen.subscribe').map((p) => [p.consumerId, p.tier, p.maxFps]);
  assert.deepEqual(upserts, [
    ['macpro-agg:ios-sim', 'grid', 15],
    ['macpro-agg:ios-sim', 'focus', 60],
    ['macpro-agg:ios-sim', 'grid', 15],
  ]);
  assert.equal(requests('screen.unsubscribe').length, 0);

  unsubscribeScreen(gridViewer.handler);
  assert.deepEqual(requests('screen.unsubscribe'), [
    {
      slotId: 'macpro-agg',
      resourceId: 'ios-sim',
      platform: 'ios',
      frameKey: 'macpro-agg:ios-sim',
      consumerId: 'macpro-agg:ios-sim',
    },
  ]);
  assert.equal(hasScreenSession('macpro-agg:ios-sim'), false);
});

test('late join: frames wait for the response, then one IDR request, then the first keyframe', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  resetMocks([{ slot: 'macpro-late', platform: 'ios' }]);
  const key = 'macpro-late:ios-sim';
  const first = new FakeSocket();
  const a = await subscribeScreen({
    slotId: 'macpro-late',
    resourceId: 'ios-sim',
    ws: first,
    resourceIndex: 2,
    protocolVersion: 2,
  });
  admitScreenSubscription(a.handler);
  ingestNodeFrameV2(nodeFrame(key, true, 1), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, false, 2), nodeSocket);

  const late = new FakeSocket();
  const b = await subscribeScreen({
    slotId: 'macpro-late',
    resourceId: 'ios-sim',
    ws: late,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  t.after(() => {
    unsubscribeScreen(a.handler);
    unsubscribeScreen(b.handler);
  });
  ingestNodeFrameV2(nodeFrame(key, false, 3), nodeSocket);
  assert.equal(late.sent.length, 0, 'no binary frame before the subscribe response');

  sentRequests.length = 0;
  admitScreenSubscription(b.handler);
  // The first viewer's join IDR went out <30 ms ago, so this one is the coalesced trailing request.
  assert.equal(requests('screen.requestIdr').length, 0);
  t.mock.timers.tick(30);
  assert.deepEqual(requests('screen.requestIdr'), [
    { slotId: 'macpro-late', platform: 'ios', resourceId: 'ios-sim', frameKey: key, captureGen: 7 },
  ]);
  ingestNodeFrameV2(nodeFrame(key, false, 4), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, true, 5), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, false, 6), nodeSocket);

  assert.deepEqual(
    first.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [1, 2, 3, 4, 5, 6],
  );
  const lateFrames = late.sent.map((bytes) => decodeStreamFrameV2(bytes));
  assert.deepEqual(
    lateFrames.map((f) => f.seq),
    [5, 6],
  );
  assert.equal(lateFrames[0]!.resourceIndex, 0);
});

test('0xAE frames from a socket that is not the session node are dropped; v2 never fans out by bare slot', async (t) => {
  resetMocks([{ slot: 'macpro-id', platform: 'ios' }]);
  const key = 'macpro-id:ios-sim';
  const ws = new FakeSocket();
  const sub = await subscribeScreen({
    slotId: 'macpro-id',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  t.after(() => unsubscribeScreen(sub.handler));
  admitScreenSubscription(sub.handler);

  ingestNodeFrameV2(nodeFrame(key, true, 1), { id: 'mini-node-socket' });
  ingestNodeFrameV2(nodeFrame('macpro-id', true, 2), nodeSocket);
  ingestNodeFrame('macpro-id', new Uint8Array([0x65]), true, 390, 844, nodeSocket);
  ingestNodeFrame(key, new Uint8Array([0x65]), true, 390, 844, nodeSocket);
  assert.equal(ws.sent.length, 0);

  ingestNodeFrameV2(nodeFrame(key, true, 3), nodeSocket);
  assert.deepEqual(
    ws.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [3],
  );

  // The pools moved the slot: the session's node no longer speaks for it.
  placeSlots('mini', [{ slot: 'macpro-id', platform: 'ios' }]);
  ingestNodeFrameV2(nodeFrame(key, true, 4), nodeSocket);
  assert.equal(ws.sent.length, 1);

  // The next viewer gets a session on the new machine, with none of the old one's frames.
  const miniSocket = { id: 'mini-node-socket' };
  mockLocality = { machine: 'mini', isLocal: false };
  mockNode = { machine: 'mini', ws: miniSocket };
  const movedWs = new FakeSocket();
  const moved = await subscribeScreen({
    slotId: 'macpro-id',
    resourceId: 'ios-sim',
    ws: movedWs,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  t.after(() => unsubscribeScreen(moved.handler));
  admitScreenSubscription(moved.handler);
  assert.equal(requests('screen.subscribe').length, 2);
  ingestNodeFrameV2(nodeFrame(key, true, 5), miniSocket);
  assert.deepEqual(
    movedWs.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [5],
  );
});

test('viewers that subscribe while the slot moves get one session on its new machine', async (t) => {
  resetMocks([{ slot: 'macpro-move', platform: 'ios' }]);
  const miniSocket = { id: 'mini-node-socket' };
  onResolveStream = () => {
    // The first viewer's session is starting on macpro when the pools move the slot.
    onResolveStream = undefined;
    placeSlots('mini', [{ slot: 'macpro-move', platform: 'ios' }]);
    mockLocality = { machine: 'mini', isLocal: false };
    mockNode = { machine: 'mini', ws: miniSocket };
  };
  const sockets = [new FakeSocket(), new FakeSocket()];
  const subs = await Promise.all(
    sockets.map((ws) =>
      subscribeScreen({
        slotId: 'macpro-move',
        resourceId: 'ios-sim',
        ws,
        resourceIndex: 0,
        protocolVersion: 2,
      }),
    ),
  );
  for (const { handler } of subs) {
    t.after(() => unsubscribeScreen(handler));
    admitScreenSubscription(handler);
  }
  assert.equal(requests('screen.subscribe').length, 2, 'the abandoned start, then one on mini');
  ingestNodeFrameV2(nodeFrame('macpro-move:ios-sim', true, 1), miniSocket);
  for (const ws of sockets) assert.equal(ws.sent.length, 1);
});

test('a v1 (0xAF) node feeds v2 viewers as 0xDE with gateway seq/pts and keeps legacy bare-slot routing', async (t) => {
  resetMocks([{ slot: 'macpro-audiolab-1', platform: 'ios' }]);
  mockNodeProtocolVersion = 1;
  const simWs = new FakeSocket();
  const browserWs = new FakeSocket();
  const sim = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'ios-sim',
    ws: simWs,
    resourceIndex: 1,
    protocolVersion: 2,
  });
  const browser = await subscribeScreen({
    slotId: 'macpro-audiolab-1',
    resourceId: 'browser',
    ws: browserWs,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  t.after(() => {
    unsubscribeScreen(sim.handler);
    unsubscribeScreen(browser.handler);
  });
  admitScreenSubscription(sim.handler);
  admitScreenSubscription(browser.handler);
  assert.equal(requests('screen.requestIdr').length, 0, 'v1 nodes have no screen.requestIdr');

  ingestNodeFrame('macpro-audiolab-1:ios-sim', new Uint8Array([0x0a]), true, 390, 844, nodeSocket);
  ingestNodeFrame('macpro-audiolab-1:ios-sim', new Uint8Array([0x0b]), false, 0, 0, nodeSocket);
  ingestNodeFrame('macpro-audiolab-1:browser', new Uint8Array([0x0c]), true, 1280, 720, nodeSocket);
  // Legacy bare slotId frames (older nodes without resource qualification) still route.
  ingestNodeFrame('macpro-audiolab-1', new Uint8Array([0x0d]), false, 390, 844, nodeSocket);

  const simFrames = simWs.sent.map((bytes) => decodeStreamFrameV2(bytes));
  assert.deepEqual(
    simFrames.map((f) => [...f.payload]),
    [[0x0a], [0x0b], [0x0d]],
  );
  assert.deepEqual(
    simFrames.map((f) => f.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    simFrames.map((f) => [f.width, f.height]),
    [
      [390, 844],
      [390, 844],
      [390, 844],
    ],
  );
  assert.equal(simFrames[0]!.resourceIndex, 1);
  assert.ok(simFrames[1]!.capturePtsUs >= simFrames[0]!.capturePtsUs, 'monotonic gateway pts');
  assert.deepEqual(
    browserWs.sent.map((bytes) => [...decodeStreamFrameV2(bytes).payload]),
    [[0x0c], [0x0d]],
  );
});

test('no connected node: subscribe fails with a clear error and the gateway spawns nothing', async () => {
  resetMocks([{ slot: 'macpro-mm-pixel6', platform: 'android' }]);
  mockNode = undefined;
  await assert.rejects(
    subscribeScreen({
      slotId: 'macpro-mm-pixel6',
      resourceId: 'android-device',
      ws: new FakeSocket(),
      resourceIndex: 0,
    }),
    /node agent on macpro, which is not connected/,
  );
  assert.equal(hasScreenSession('macpro-mm-pixel6:android-device'), false);
  assert.equal(sentRequests.length, 0);
});

test('passive source without on-demand IDR: late joiner replays the cached keyframe chain as catch-up', async (t) => {
  resetMocks([{ slot: 'macpro-passive', platform: 'android' }]);
  mockIdrSupported = false;
  const key = 'macpro-passive:android-emu';
  const first = new FakeSocket();
  const a = await subscribeScreen({
    slotId: 'macpro-passive',
    resourceId: 'android-emu',
    ws: first,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  admitScreenSubscription(a.handler);
  await flush(); // the node answers the join IDR request with supported:false
  ingestNodeFrameV2(nodeFrame(key, false, 1), nodeSocket); // orphan delta: never cached
  ingestNodeFrameV2(nodeFrame(key, true, 2), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, false, 3), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, false, 4), nodeSocket);

  const late = new FakeSocket();
  const b = await subscribeScreen({
    slotId: 'macpro-passive',
    resourceId: 'android-emu',
    ws: late,
    resourceIndex: 1,
    protocolVersion: 2,
  });
  t.after(() => {
    unsubscribeScreen(a.handler);
    unsubscribeScreen(b.handler);
  });
  admitScreenSubscription(b.handler);
  ingestNodeFrameV2(nodeFrame(key, false, 5), nodeSocket);

  const replay = late.sent.map((bytes) => decodeStreamFrameV2(bytes));
  assert.deepEqual(
    replay.map((f) => [f.seq, f.keyFrame, f.catchUp]),
    [
      [2, true, true],
      [3, false, true],
      [4, false, true],
      [5, false, false],
    ],
  );
  // A new capture generation invalidates the chain: the next joiner gets nothing until a keyframe.
  ingestNodeFrameV2({ ...nodeFrame(key, false, 6), captureGen: 8 }, nodeSocket);
  const third = new FakeSocket();
  const c = await subscribeScreen({
    slotId: 'macpro-passive',
    resourceId: 'android-emu',
    ws: third,
    resourceIndex: 2,
    protocolVersion: 2,
  });
  t.after(() => unsubscribeScreen(c.handler));
  admitScreenSubscription(c.handler);
  assert.equal(third.sent.length, 0);
});

class FeedState {
  readonly ws = new FakeSocket();
  readonly screenHandlers = new Map<string, ScreenFrameHandler>();
}

test('route: a sole viewer re-subscribing grid -> focus -> grid is retiered in place', async (t) => {
  resetMocks([{ slot: 'macpro-route', platform: 'ios' }]);
  const state = new FeedState();
  const events: StreamTierChangedPayload[] = [];
  const params = { slotId: 'macpro-route', resourceId: 'ios-sim', protocolVersion: 2 };
  const subscribe = async (tier: 'grid' | 'focus') => {
    const retier = state.screenHandlers.size > 0; // the UI marks tier-only changes
    const request = { ...params, tier, ...(retier ? { retier: true } : {}) };
    const result = await subscribeStreamFeed(state, request, (p) => events.push(p));
    activateStreamSubscription(state, request);
    return result;
  };
  t.after(() => {
    for (const [key, handler] of state.screenHandlers)
      streamUnsubscribe(state.ws, key, handler, 'ios-sim');
  });

  const first = await subscribe('grid');
  const handler = state.screenHandlers.get('macpro-route:ios-sim');
  const focus = await subscribe('focus');
  const back = await subscribe('grid');

  assert.deepEqual(
    [first, focus, back].map((r) => [r.resourceIndex, r.requestedTier, r.effectiveTier]),
    [
      [0, 'grid', 'grid'],
      [0, 'focus', 'focus'],
      [0, 'grid', 'grid'],
    ],
  );
  assert.equal(state.screenHandlers.get('macpro-route:ios-sim'), handler, 'same viewer');
  assert.equal(hasScreenSession('macpro-route:ios-sim'), true);
  assert.equal(requests('screen.unsubscribe').length, 0, 'capture never torn down');
  assert.deepEqual(
    requests('screen.subscribe').map((p) => [p.consumerId, p.tier]),
    [
      ['macpro-route:ios-sim', 'grid'],
      ['macpro-route:ios-sim', 'focus'],
      ['macpro-route:ios-sim', 'grid'],
    ],
  );
  // Frames keep flowing to the same viewer without a second late-join gate.
  ingestNodeFrameV2(nodeFrame('macpro-route:ios-sim', true, 1), nodeSocket);
  ingestNodeFrameV2(nodeFrame('macpro-route:ios-sim', false, 2), nodeSocket);
  assert.deepEqual(
    state.ws.sent.map((bytes) => [
      decodeStreamFrameV2(bytes).seq,
      decodeStreamFrameV2(bytes).resourceIndex,
    ]),
    [
      [1, 0],
      [2, 0],
    ],
  );
  assert.equal(events.length, 0);
});

test('in-band focusTier re-tiers the session, notifies viewers and resizes the Hop 3 ceiling', async (t) => {
  resetMocks([{ slot: 'macpro-band', platform: 'ios' }]);
  const key = 'macpro-band:ios-sim';
  const ws = new FakeSocket();
  const events: StreamTierChangedPayload[] = [];
  const sub = await subscribeScreen({
    slotId: 'macpro-band',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 0,
    protocolVersion: 2,
    notifyTierChanged: (p) => events.push(p),
  });
  t.after(() => unsubscribeScreen(sub.handler));
  admitScreenSubscription(sub.handler);
  ingestNodeFrameV2(nodeFrame(key, true, 1), nodeSocket);
  assert.equal(events.length, 0, 'grid frames match the negotiated tier');

  // The node promoted the source on its own (e.g. a recording released its pin).
  ingestNodeFrameV2({ ...nodeFrame(key, false, 2), focusTier: true }, nodeSocket);
  ws.bufferedAmount = 48 * 1024; // above the grid ceiling, below the focus one
  ingestNodeFrameV2({ ...nodeFrame(key, false, 3), focusTier: true }, nodeSocket);
  assert.deepEqual(
    ws.sent.map((bytes) => decodeStreamFrameV2(bytes).seq),
    [1, 2, 3],
  );
  ingestNodeFrameV2(nodeFrame(key, false, 4), nodeSocket); // back to grid: 48 KiB is congested
  assert.equal(ws.sent.length, 3);
  assert.deepEqual(
    events.map((e) => [e.requestedTier, e.effectiveTier]),
    [
      ['grid', 'focus'],
      ['grid', 'grid'],
    ],
  );
});

async function passiveViewers(t: import('node:test').TestContext, slot: string) {
  // Mocked timers: a coalesced trailing IDR request must not fire mid-assertion.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  resetMocks([{ slot, platform: 'android' }]);
  mockIdrSupported = false;
  const key = `${slot}:android-emu`;
  const healthy = new FakeSocket();
  const slow = new FakeSocket();
  const subs = await Promise.all(
    [healthy, slow].map((ws, resourceIndex) =>
      subscribeScreen({
        slotId: slot,
        resourceId: 'android-emu',
        ws,
        resourceIndex,
        protocolVersion: 2,
      }),
    ),
  );
  t.after(() => {
    for (const sub of subs) unsubscribeScreen(sub.handler);
  });
  for (const sub of subs) admitScreenSubscription(sub.handler);
  await flush(); // the node answers the join IDR request with supported:false
  ingestNodeFrameV2(nodeFrame(key, true, 1), nodeSocket);
  ingestNodeFrameV2(nodeFrame(key, false, 2), nodeSocket);
  return { key, healthy, slow, slowHandler: subs[1]!.handler };
}

const seqs = (ws: FakeSocket) =>
  ws.sent.map((bytes) => {
    const f = decodeStreamFrameV2(bytes);
    return [f.seq, f.catchUp ?? false];
  });

test('passive source: Hop 3 drain recovery replays the cached GOP to that viewer once', async (t) => {
  const { key, healthy, slow } = await passiveViewers(t, 'macpro-drain');
  slow.bufferedAmount = 40 * 1024;
  ingestNodeFrameV2(nodeFrame(key, false, 3), nodeSocket);
  slow.bufferedAmount = 0;
  sentRequests.length = 0;
  ingestNodeFrameV2(nodeFrame(key, false, 4), nodeSocket); // recovery happens on this frame
  await flush();
  ingestNodeFrameV2(nodeFrame(key, false, 5), nodeSocket);

  assert.deepEqual(seqs(healthy), [
    [1, false],
    [2, false],
    [3, false],
    [4, false],
    [5, false],
  ]);
  assert.deepEqual(seqs(slow), [
    [1, false],
    [2, false],
    [1, true],
    [2, true],
    [3, true],
    [4, true],
    [5, false],
  ]);
  assert.equal(requests('screen.requestIdr').length, 0, 'no IDR the source cannot produce');
});

test('passive source: browser stream.requestIdr replays the cached GOP instead of asking the node', async (t) => {
  const { key, slow, slowHandler } = await passiveViewers(t, 'macpro-browser-idr');
  sentRequests.length = 0;
  assert.equal(requestViewerKeyframe(slowHandler), true);
  ingestNodeFrameV2(nodeFrame(key, false, 3), nodeSocket); // emitted before the deferred replay
  await flush();
  ingestNodeFrameV2(nodeFrame(key, false, 4), nodeSocket);
  assert.deepEqual(seqs(slow), [
    [1, false],
    [2, false],
    [1, true],
    [2, true],
    [3, true],
    [4, false],
  ]);
  assert.equal(requests('screen.requestIdr').length, 0);
});

test('0xAF frames: only the owning node may feed a v1 session; v2 sessions reject 0xAF', async (t) => {
  resetMocks([{ slot: 'macpro-legacy', platform: 'ios' }]);
  mockNodeProtocolVersion = 1;
  const ws = new FakeSocket();
  const sub = await subscribeScreen({
    slotId: 'macpro-legacy',
    resourceId: 'ios-sim',
    ws,
    resourceIndex: 0,
    protocolVersion: 2,
  });
  t.after(() => unsubscribeScreen(sub.handler));
  admitScreenSubscription(sub.handler);
  ingestNodeFrame('macpro-legacy:ios-sim', new Uint8Array([1]), true, 390, 844, { id: 'other' });
  ingestNodeFrame('macpro-legacy', new Uint8Array([2]), true, 390, 844, { id: 'other' });
  assert.equal(ws.sent.length, 0);
  ingestNodeFrame('macpro-legacy:ios-sim', new Uint8Array([3]), true, 390, 844, nodeSocket);
  assert.deepEqual(
    ws.sent.map((bytes) => [...decodeStreamFrameV2(bytes).payload]),
    [[3]],
  );
});

test('route: a repeat subscribe with a fresh decoder re-bootstraps from the cached GOP; a retier does not', async (t) => {
  const { key, healthy } = await passiveViewers(t, 'macpro-resume');
  const state = new FeedState();
  const params = { slotId: 'macpro-resume', resourceId: 'android-emu', protocolVersion: 2 };
  t.after(() => {
    for (const [feed, handler] of state.screenHandlers)
      streamUnsubscribe(state.ws, feed, handler, 'android-emu');
  });
  await subscribeStreamFeed(state, params, () => {});
  activateStreamSubscription(state, params);
  await flush();
  ingestNodeFrameV2(nodeFrame(key, false, 3), nodeSocket);
  const replayed = () => seqs(state.ws).filter(([, catchUp]) => catchUp).length;
  assert.equal(replayed(), 2, 'first admission replays the chain (1, 2)');

  // Pause + immediate resume: the browser built a new decoder and re-subscribed the same feed.
  await subscribeStreamFeed(state, params, () => {});
  activateStreamSubscription(state, params);
  await flush();
  assert.equal(replayed(), 5, 'the fresh decoder gets the chain again (1, 2, 3)');

  // A tier-only change keeps the running decoder: no replay.
  const retier = { ...params, tier: 'focus' as const, retier: true };
  await subscribeStreamFeed(state, retier, () => {});
  activateStreamSubscription(state, retier);
  await flush();
  assert.equal(replayed(), 5);
  assert.equal(seqs(healthy).length, 3, 'the other tab is unaffected');
});

test('a subscribe reply does not move the confirmed tier; the in-band focus frame notifies every viewer', async (t) => {
  resetMocks([{ slot: 'macpro-sibling', platform: 'ios' }]);
  const key = 'macpro-sibling:ios-sim';
  const tabA = new FakeSocket();
  const eventsA: StreamTierChangedPayload[] = [];
  const a = await subscribeScreen({
    slotId: 'macpro-sibling',
    resourceId: 'ios-sim',
    ws: tabA,
    resourceIndex: 0,
    protocolVersion: 2,
    notifyTierChanged: (p) => eventsA.push(p),
  });
  admitScreenSubscription(a.handler);
  ingestNodeFrameV2(nodeFrame(key, true, 1), nodeSocket); // confirms grid in-band

  const state = new FeedState();
  const eventsB: StreamTierChangedPayload[] = [];
  const params = { slotId: 'macpro-sibling', resourceId: 'ios-sim', protocolVersion: 2 };
  t.after(() => {
    unsubscribeScreen(a.handler);
    for (const [feed, handler] of state.screenHandlers)
      streamUnsubscribe(state.ws, feed, handler, 'ios-sim');
  });
  await subscribeStreamFeed(state, { ...params, tier: 'focus' }, (p) => eventsB.push(p));
  activateStreamSubscription(state, params);
  assert.equal(eventsA.length, 0, 'the node reply alone is not a confirmed tier change');

  ingestNodeFrameV2({ ...nodeFrame(key, true, 2), focusTier: true }, nodeSocket);
  assert.deepEqual(
    [eventsA.at(-1)?.effectiveTier, eventsB.at(-1)?.effectiveTier],
    ['focus', 'focus'],
  );
});
