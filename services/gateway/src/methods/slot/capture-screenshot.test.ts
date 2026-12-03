import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ProjectVars, SlotVars } from '../../core/index.js';
import type { ConnectedNode } from '../../fleet/machine-registry.js';

import {
  resolveSlotScreenshotTarget,
  slotCaptureScreenshot,
  type SlotCaptureScreenshotDeps,
} from './capture-screenshot.js';

function makePngBase64(width: number, height: number): string {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

function makeSlotVars(overrides: Partial<SlotVars> = {}): SlotVars {
  return {
    slotId: 'host-slot-1',
    machine: 'worker-a',
    platform: 'ios',
    host: 'worker-a',
    sshUser: 'operator',
    osType: 'darwin',
    claudePath: 'claude',
    codexPath: 'codex',
    opencodePath: 'opencode',
    cursorPath: 'cursor',
    grokPath: 'grok',
    dispatchCmd: '',
    recycleCmd: '',
    repo: '/srv/repo',
    session: 'slot-1',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'worker-a',
    remoteRepo: '/srv/repo',
    projectName: 'demo-project',
    resourceVars: {},
    ...overrides,
  };
}

function makeDeps(overrides: Partial<SlotCaptureScreenshotDeps> = {}): SlotCaptureScreenshotDeps {
  return {
    loadSlotVars: async () => makeSlotVars(),
    loadProjectVars: async () => ({ runtimeDir: '.runtime' }) as ProjectVars,
    resolveSlotStreamAsync: async () => ({
      iosWindowName: 'sim-1',
      androidSerial: '',
      browserPid: null,
    }),
    getSlotLocality: async () => ({ machine: 'worker-a', isLocal: false }),
    getNode: () => ({ machine: 'worker-a' }) as ConnectedNode,
    sendNodeRequest: async () => ({
      data: makePngBase64(1179, 2556),
      mimeType: 'image/png',
      width: 1179,
      height: 2556,
      timestamp: 1_700_000_000_000,
    }),
    now: () => new Date('2026-12-03T10:00:00.000Z'),
    ...overrides,
  };
}

test('slotCaptureScreenshot validates params before loading slot state', async () => {
  await assert.rejects(slotCaptureScreenshot({ slotId: '   ' }, makeDeps()), /slotId is required/);
  await assert.rejects(
    slotCaptureScreenshot({ slotId: 'slot-1', maxWidth: -1 }, makeDeps()),
    /maxWidth must be an integer/,
  );
  await assert.rejects(
    slotCaptureScreenshot({ slotId: 'slot-1', maxWidth: 9999 }, makeDeps()),
    /maxWidth must be an integer/,
  );
  await assert.rejects(
    slotCaptureScreenshot({ slotId: 'slot-1', resourceId: 42 as unknown as string }, makeDeps()),
    /resourceId must be a string/,
  );
});

test('resolveSlotScreenshotTarget resolves Android, iOS, CDP, and terminal-only slots accurately', () => {
  const android = resolveSlotScreenshotTarget({
    slotVars: makeSlotVars({
      slotId: 'worker-a-android-1',
      platform: 'android',
      resourceVars: { adb_port: '5554' },
    }),
    streamInfo: { iosWindowName: '', androidSerial: '', browserPid: null },
  });
  assert.equal(android.ok, true);
  if (android.ok) {
    assert.equal(android.source, 'android');
    assert.equal(android.androidSerial, 'emulator-5554');
    assert.equal(android.targetLabel, 'Android · emulator-5554');
  }

  const cdp = resolveSlotScreenshotTarget({
    slotVars: makeSlotVars({
      slotId: 'worker-a-ext-1',
      platform: 'chrome-extension',
      resourceVars: { cdp_port: '9222' },
    }),
    streamInfo: { iosWindowName: '', androidSerial: '', browserPid: null },
    runtimeDir: '.runtime',
  });
  assert.equal(cdp.ok, true);
  if (cdp.ok) {
    assert.equal(cdp.source, 'cdp');
    assert.equal(cdp.cdpPort, 9222);
    assert.equal(cdp.nodePlatform, 'chrome-extension');
    assert.equal(cdp.runtimeDir, '.runtime');
  }

  const terminal = resolveSlotScreenshotTarget({
    slotVars: makeSlotVars({
      slotId: 'worker-a-term-1',
      platform: 'terminal',
      resourceVars: {},
    }),
    streamInfo: { iosWindowName: 'term-1', androidSerial: '', browserPid: null },
  });
  assert.equal(terminal.ok, false);
  if (!terminal.ok) {
    assert.match(terminal.unavailableReason, /no active device, simulator, or browser CDP target/i);
  }

  // Strict explicit resourceId does not silently fall back to unrelated resourceVars.
  const strictMissing = resolveSlotScreenshotTarget({
    slotVars: makeSlotVars({
      slotId: 'worker-a-dual-1',
      platform: 'android',
      resourceVars: { adb_serial: 'emulator-5554' },
    }),
    streamInfo: { iosWindowName: '', androidSerial: '', browserPid: null },
    resourceId: 'android-device',
  });
  assert.equal(strictMissing.ok, false);
});

test('slotCaptureScreenshot routes iOS capture to node and falls back to PNG header dimensions for older nodes', async () => {
  const pngB64 = makePngBase64(1206, 2622);
  let sentMethod = '';
  let sentParams: Record<string, unknown> = {};
  const result = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1', maxWidth: 1080 },
    makeDeps({
      loadSlotVars: async () =>
        makeSlotVars({
          slotId: 'worker-a-ios-1',
          platform: 'ios',
          resourceVars: { simulator_udid: 'SIM-UDID-42' },
        }),
      sendNodeRequest: async (_node, method, params) => {
        sentMethod = method;
        sentParams = params;
        // Simulate an older node that omits mimeType and sets height: 0.
        return { data: pngB64, width: 0, height: 0, timestamp: 123 };
      },
    }),
  );

  assert.equal(sentMethod, 'screen.thumbnail');
  assert.equal(sentParams.platform, 'ios');
  assert.equal(sentParams.iosSimulator, 'SIM-UDID-42');
  assert.equal(sentParams.maxWidth, 1080);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.dataBase64, pngB64);
    assert.equal(result.width, 1206);
    assert.equal(result.height, 2622);
    assert.equal(result.source, 'ios');
    assert.equal(result.targetLabel, 'iOS · SIM-UDID-42');
    assert.equal(result.capturedAt, '2026-12-03T10:00:00.000Z');
  }
});

test('slotCaptureScreenshot returns actionable unavailableReason when node is offline or simulator is not booted', async () => {
  const offline = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1' },
    makeDeps({ getNode: () => undefined }),
  );
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.match(offline.unavailableReason, /Node agent for worker-a is offline/);
  }

  const unbooted = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1' },
    makeDeps({
      sendNodeRequest: async () => {
        throw new Error('iOS simulator sim-1 is not booted');
      },
    }),
  );
  assert.equal(unbooted.ok, false);
  if (!unbooted.ok) {
    assert.equal(unbooted.source, 'ios');
    assert.match(unbooted.unavailableReason, /is not booted/i);
  }
});

test('slotCaptureScreenshot skips node RPC entirely when slot has no capturable target', async () => {
  let nodeCalled = false;
  const result = await slotCaptureScreenshot(
    { slotId: 'worker-a-core-1' },
    makeDeps({
      loadSlotVars: async () =>
        makeSlotVars({ slotId: 'worker-a-core-1', platform: 'core', resourceVars: {} }),
      sendNodeRequest: async () => {
        nodeCalled = true;
        return {};
      },
    }),
  );
  assert.equal(nodeCalled, false);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.unavailableReason, /no active device, simulator, or browser CDP target/i);
  }
});
