import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

type MockSlot = {
  slot: string;
  platform: string;
  currentRunId?: string | null;
};

type SentNodeRequest = {
  method: string;
  params: Record<string, unknown>;
};

let mockFleet: { slots: MockSlot[] } | null = null;
let mockLocality: { machine: string; isLocal: boolean } = { machine: 'macpro', isLocal: true };
let mockNode: { machine: string } | undefined = { machine: 'macpro' };
let mockAdbBinary: string | undefined;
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
let mockStreamInfoResult = {
  iosWindowName: 'audiolab-1',
  androidSerial: '49011FDKD0012X',
  browserPid: null as number | null,
};
let mockExecStdout = '54321\n';
const sentRequests: SentNodeRequest[] = [];

const realAdbPath = await import('../core/adb-path.js');
mock.module('../core/adb-path.js', {
  namedExports: {
    ...realAdbPath,
    resolveAdbBinary: () => mockAdbBinary ?? realAdbPath.resolveAdbBinary(),
  },
});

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
      return mockStreamInfoResult;
    },
  },
});

const {
  hasScreenSession,
  ingestNodeFrame,
  resolveCapturePlatform,
  subscribeScreen,
  unsubscribeScreen,
} = await import('./screen-session.js');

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
  sentRequests.length = 0;
  mockStreamInfoByCall = [];
  mockFleet = { slots: [{ slot: 'macpro-audiolab-1', platform: 'ios' }] };
  mockLocality = { machine: 'macpro', isLocal: true };
  mockNode = { machine: 'macpro' };
  mockSlotVars = {
    remoteRepo: '/Users/deeeed/repos/audiolab-1',
    projectName: 'audiolab-farm',
    resourceVars: { cdp_port: '9301' },
  };
  mockRuntimeDir = '.farmslot-runtime';
  mockExecStdout = '54321\n';
  mockStreamInfoResult = {
    iosWindowName: 'audiolab-1',
    androidSerial: '',
    browserPid: null,
  };

  const handler = () => {};
  t.after(() => {
    unsubscribeScreen('macpro-audiolab-1:browser', handler);
  });

  await subscribeScreen('macpro-audiolab-1', '', handler, 15, 720, undefined, undefined, 'browser');

  assert.deepEqual(mockStreamInfoByCall, [{ slotId: 'macpro-audiolab-1', resourceId: 'browser' }]);
  const subscribeCall = sentRequests.find((req) => req.method === 'screen.subscribe');
  assert.ok(subscribeCall, 'expected screen.subscribe RPC');
  assert.equal(subscribeCall.params.platform, 'web');
  assert.equal(subscribeCall.params.resourceId, 'browser');
  assert.equal(subscribeCall.params.frameKey, 'macpro-audiolab-1:browser');
  assert.equal(subscribeCall.params.browserPid, 54321);
  assert.equal(subscribeCall.params.cdpPort, 9301);
  assert.equal(subscribeCall.params.repo, '/Users/deeeed/repos/audiolab-1');
  assert.equal(subscribeCall.params.runtimeDir, '.farmslot-runtime');
  assert.equal(subscribeCall.params.windowAppName, undefined);
  assert.equal(subscribeCall.params.iosWindowName, undefined);
  assert.equal(subscribeCall.params.androidSerial, undefined);
});

test('multi-resource ios slot subscribing to ios-sim keeps Simulator capture target', async (t) => {
  sentRequests.length = 0;
  mockStreamInfoByCall = [];
  mockFleet = { slots: [{ slot: 'macpro-audiolab-1', platform: 'ios' }] };
  mockNode = { machine: 'macpro' };
  mockStreamInfoResult = {
    iosWindowName: 'audiolab-1',
    androidSerial: '',
    browserPid: null,
  };

  const handler = () => {};
  t.after(() => {
    unsubscribeScreen('macpro-audiolab-1:ios-sim', handler);
  });

  await subscribeScreen('macpro-audiolab-1', '', handler, 15, 720, undefined, undefined, 'ios-sim');

  const subscribeCall = sentRequests.find((req) => req.method === 'screen.subscribe');
  assert.ok(subscribeCall, 'expected screen.subscribe RPC');
  assert.equal(subscribeCall.params.platform, 'ios');
  assert.equal(subscribeCall.params.resourceId, 'ios-sim');
  assert.equal(subscribeCall.params.frameKey, 'macpro-audiolab-1:ios-sim');
  assert.equal(subscribeCall.params.windowAppName, 'Simulator');
  assert.equal(subscribeCall.params.iosWindowName, 'audiolab-1');
  assert.equal(subscribeCall.params.androidSerial, undefined);
});

test('physical android-device subscription passes resourceId and resolved androidSerial without Simulator fields', async (t) => {
  sentRequests.length = 0;
  mockStreamInfoByCall = [];
  mockFleet = { slots: [{ slot: 'macpro-audiolab-4', platform: 'android' }] };
  mockNode = { machine: 'macpro' };
  mockStreamInfoResult = {
    iosWindowName: 'audiolab-4',
    androidSerial: '49011FDKD0012X',
    browserPid: null,
  };

  const handler = () => {};
  t.after(() => {
    unsubscribeScreen('macpro-audiolab-4:android-device', handler);
  });

  await subscribeScreen(
    'macpro-audiolab-4',
    '',
    handler,
    15,
    720,
    undefined,
    undefined,
    'android-device',
  );

  assert.deepEqual(mockStreamInfoByCall, [
    { slotId: 'macpro-audiolab-4', resourceId: 'android-device' },
  ]);
  const subscribeCall = sentRequests.find((req) => req.method === 'screen.subscribe');
  assert.ok(subscribeCall, 'expected screen.subscribe RPC');
  assert.equal(subscribeCall.params.platform, 'android');
  assert.equal(subscribeCall.params.resourceId, 'android-device');
  assert.equal(subscribeCall.params.frameKey, 'macpro-audiolab-4:android-device');
  assert.equal(subscribeCall.params.androidSerial, '49011FDKD0012X');
  assert.equal(subscribeCall.params.windowAppName, undefined);
  assert.equal(subscribeCall.params.iosWindowName, undefined);
});

test('ingestNodeFrame routes resource-qualified frames only to their matching pane on multi-resource slots', async (t) => {
  sentRequests.length = 0;
  mockFleet = { slots: [{ slot: 'macpro-audiolab-1', platform: 'ios' }] };
  mockNode = { machine: 'macpro' };
  mockStreamInfoResult = {
    iosWindowName: 'audiolab-1',
    androidSerial: '',
    browserPid: null,
  };

  const browserFrames: Uint8Array[] = [];
  const simFrames: Uint8Array[] = [];
  const browserHandler = (payload: Uint8Array) => browserFrames.push(payload);
  const simHandler = (payload: Uint8Array) => simFrames.push(payload);

  t.after(() => {
    unsubscribeScreen('macpro-audiolab-1:browser', browserHandler);
    unsubscribeScreen('macpro-audiolab-1:ios-sim', simHandler);
  });

  await subscribeScreen(
    'macpro-audiolab-1',
    '',
    browserHandler,
    15,
    720,
    undefined,
    undefined,
    'browser',
  );
  await subscribeScreen(
    'macpro-audiolab-1',
    '',
    simHandler,
    15,
    720,
    undefined,
    undefined,
    'ios-sim',
  );

  const browserPayload = new Uint8Array([0x01, 0x02, 0x03]);
  const simPayload = new Uint8Array([0x0a, 0x0b, 0x0c]);

  ingestNodeFrame('macpro-audiolab-1:browser', browserPayload, true, 1280, 720);
  ingestNodeFrame('macpro-audiolab-1:ios-sim', simPayload, true, 390, 844);

  assert.deepEqual(browserFrames, [browserPayload]);
  assert.deepEqual(simFrames, [simPayload]);

  // Late frames for an unsubscribed resource must never bleed into sibling panes.
  unsubscribeScreen('macpro-audiolab-1:browser', browserHandler);
  ingestNodeFrame('macpro-audiolab-1:browser', new Uint8Array([0x99]), true, 1280, 720);
  assert.deepEqual(simFrames, [simPayload]);

  // Legacy bare slotId frames (older nodes without resource qualification) still route.
  const legacyPayload = new Uint8Array([0x77]);
  ingestNodeFrame('macpro-audiolab-1', legacyPayload, true, 390, 844);
  assert.deepEqual(simFrames, [simPayload, legacyPayload]);
});

test('direct Android fallback rejects subscribeScreen when adb fails to spawn with ENOENT', async (t) => {
  mockFleet = { slots: [{ slot: 'macpro-mm-pixel6', platform: 'android' }] };
  mockNode = undefined;
  mockAdbBinary = '/nonexistent/farmslot-missing-adb-binary';
  mockStreamInfoResult = {
    iosWindowName: 'mm-pixel6',
    androidSerial: '49011FDKD0012X',
    browserPid: null,
  };

  t.after(() => {
    mockAdbBinary = undefined;
    mockNode = { machine: 'macpro' };
  });

  await assert.rejects(
    subscribeScreen(
      'macpro-mm-pixel6',
      '',
      () => {},
      15,
      720,
      undefined,
      undefined,
      'android-device',
    ),
    /ENOENT/,
  );
  assert.equal(hasScreenSession('macpro-mm-pixel6:android-device'), false);
});
