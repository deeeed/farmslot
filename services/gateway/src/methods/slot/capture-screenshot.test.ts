import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ProjectVars, RawPoolJson } from '../../core/index.js';
import type { ConnectedNode } from '../../fleet/machine-registry.js';

import {
  resolveSlotScreenshotTarget,
  slotCaptureScreenshot,
  type SlotCaptureScreenshotDeps,
} from './capture-screenshot.js';
import type { IndexedSlotScreenshotSource } from './screenshot-source.js';

function makePngBase64(width: number, height: number): string {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf.toString('base64');
}

function makeSlotSource(
  overrides: Partial<IndexedSlotScreenshotSource> = {},
): IndexedSlotScreenshotSource {
  return {
    slotId: 'worker-a-ios-1',
    machine: 'worker-a',
    platform: 'ios',
    projectName: 'demo-project',
    repo: '/srv/repo',
    resources: {
      'ios-sim': { simulator: 'sim-1' },
    },
    ...overrides,
  };
}

function makePoolSnapshot(slots: IndexedSlotScreenshotSource[]) {
  const poolBySlot = new Map<string, Array<{ file: string; pool: RawPoolJson }>>();
  for (const slot of slots) {
    const typedResources: Record<string, Record<string, string | number | boolean>> = {};
    for (const [resourceId, cfg] of Object.entries(slot.resources)) {
      const entry: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(cfg)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          entry[key] = value;
        }
      }
      typedResources[resourceId] = entry;
    }
    const pool: RawPoolJson = {
      machine: slot.machine,
      project: slot.projectName,
      platform: slot.platform,
      os: 'darwin',
      host: slot.machine,
      ssh_user: 'operator',
      slots: [
        {
          id: slot.slotId,
          repo: slot.repo,
          session: slot.slotId,
          platform: slot.platform,
          project: slot.projectName,
          resources: typedResources,
        },
      ],
    };
    poolBySlot.set(slot.slotId, [{ file: `${slot.machine}.json`, pool }]);
  }
  return { poolBySlot };
}

function makeDeps(
  slots: IndexedSlotScreenshotSource[] = [makeSlotSource()],
  overrides: Partial<SlotCaptureScreenshotDeps> = {},
): SlotCaptureScreenshotDeps {
  return {
    readMachinePoolSnapshot: () => makePoolSnapshot(slots),
    loadProjectVars: async () => ({ runtimeDir: '.runtime' }) as ProjectVars,
    getNode: (machine) => ({ machine }) as ConnectedNode,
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

test('slotCaptureScreenshot validates params before reading pool state', async () => {
  await assert.rejects(slotCaptureScreenshot({ slotId: '   ' }, makeDeps()), /slotId is required/);
  await assert.rejects(
    slotCaptureScreenshot({ slotId: 'worker-a-ios-1', maxWidth: -1 }, makeDeps()),
    /maxWidth must be an integer/,
  );
  await assert.rejects(
    slotCaptureScreenshot({ slotId: 'worker-a-ios-1', maxWidth: 9999 }, makeDeps()),
    /maxWidth must be an integer/,
  );
  await assert.rejects(
    slotCaptureScreenshot(
      {
        slotId: 'worker-a-ios-1',
        // @ts-expect-error verifying runtime validation rejects non-string resourceId
        resourceId: 42,
      },
      makeDeps(),
    ),
    /resourceId must be a string/,
  );
});

test('resolveSlotScreenshotTarget resolves Android, iOS, CDP, and terminal-only slots accurately', () => {
  const android = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-android-1',
      platform: 'android',
      resources: { 'android-emu': { adb_port: '5554' } },
    }),
  });
  assert.equal(android.ok, true);
  if (android.ok) {
    assert.equal(android.source, 'android');
    assert.equal(android.androidSerial, 'emulator-5554');
    assert.equal(android.targetLabel, 'Android · emulator-5554');
  }

  const cdp = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-ext-1',
      platform: 'chrome-extension',
      resources: { browser: { cdp_port: '9222' } },
    }),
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
    slot: makeSlotSource({
      slotId: 'worker-a-term-1',
      platform: 'terminal',
      resources: {},
    }),
  });
  assert.equal(terminal.ok, false);
  if (!terminal.ok) {
    assert.match(terminal.unavailableReason, /no active device, simulator, or browser CDP target/i);
  }
});

test('resolveSlotScreenshotTarget isolates explicit resourceId strictly to its configured pool resource', () => {
  // Missing android-device resource must not borrow android-emu serial.
  const missingAndroidDevice = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-dual-1',
      platform: 'android',
      resources: { 'android-emu': { adb_serial: 'emulator-5554' } },
    }),
    resourceId: 'android-device',
  });
  assert.equal(missingAndroidDevice.ok, false);

  // Explicit ios-sim must not guess simulator name when ios-sim resource is absent.
  const missingIosSim = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-ios-1',
      platform: 'ios',
      resources: {},
    }),
    resourceId: 'ios-sim',
  });
  assert.equal(missingIosSim.ok, false);

  // Explicit browser-cdp must not borrow browser resource's cdp_port.
  const missingBrowserCdp = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-web-1',
      platform: 'web',
      resources: { browser: { cdp_port: 9222 } },
    }),
    resourceId: 'browser-cdp',
  });
  assert.equal(missingBrowserCdp.ok, false);

  // Explicit dev-server carrying its own cdp_port resolves strictly from dev-server.
  const devServerCdp = resolveSlotScreenshotTarget({
    slot: makeSlotSource({
      slotId: 'worker-a-web-2',
      platform: 'web',
      resources: { 'dev-server': { cdp_port: 9333 } },
    }),
    resourceId: 'dev-server',
  });
  assert.equal(devServerCdp.ok, true);
  if (devServerCdp.ok) {
    assert.equal(devServerCdp.source, 'cdp');
    assert.equal(devServerCdp.cdpPort, 9333);
  }
});

test('slotCaptureScreenshot prefers intrinsic PNG dimensions over legacy placeholder width/height=0', async () => {
  const portraitPng = makePngBase64(590, 1280);
  let sentMethod = '';
  let sentParams: Record<string, unknown> = {};
  let sentOptions: { timeout?: number; requireSameConnection?: boolean } | undefined;
  let snapshotReads = 0;

  const result = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1', maxWidth: 1280 },
    makeDeps(
      [
        makeSlotSource({
          slotId: 'worker-a-ios-1',
          platform: 'ios',
          resources: { 'ios-sim': { simulator_udid: 'SIM-UDID-42' } },
        }),
      ],
      {
        readMachinePoolSnapshot: () => {
          snapshotReads += 1;
          return makePoolSnapshot([
            makeSlotSource({
              slotId: 'worker-a-ios-1',
              platform: 'ios',
              resources: { 'ios-sim': { simulator_udid: 'SIM-UDID-42' } },
            }),
          ]);
        },
        sendNodeRequest: async (_node, method, params, options) => {
          sentMethod = method;
          sentParams = params;
          sentOptions = options;
          // Legacy node reports maxWidth as width and height: 0 even for portrait images.
          return { data: portraitPng, width: 1280, height: 0, timestamp: 123 };
        },
      },
    ),
  );

  assert.equal(snapshotReads, 1, 'must resolve machine and resources from a single snapshot');
  assert.equal(sentMethod, 'screen.thumbnail');
  assert.equal(sentOptions?.requireSameConnection, true);
  assert.equal(sentParams.platform, 'ios');
  assert.equal(sentParams.iosSimulator, 'SIM-UDID-42');
  assert.equal(sentParams.maxWidth, 1280);
  assert.equal(sentParams.timeoutMs, 14_000);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.mimeType, 'image/png');
    assert.equal(result.dataBase64, portraitPng);
    // Uses true portrait dimensions (590x1280), NOT placeholder 1280x1280.
    assert.equal(result.width, 590);
    assert.equal(result.height, 1280);
    assert.equal(result.source, 'ios');
    assert.equal(result.targetLabel, 'iOS · SIM-UDID-42');
    assert.equal(result.capturedAt, '2026-12-03T10:00:00.000Z');
  }
});

test('slotCaptureScreenshot returns actionable unavailableReason when node is offline or simulator is not booted', async () => {
  const offline = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1' },
    makeDeps([makeSlotSource()], { getNode: () => undefined }),
  );
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.match(offline.unavailableReason, /Node agent for worker-a is offline/);
  }

  const unbooted = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1' },
    makeDeps([makeSlotSource()], {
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
    makeDeps([makeSlotSource({ slotId: 'worker-a-core-1', platform: 'core', resources: {} })], {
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

test('slotCaptureScreenshot rejects oversized payloads returned by older node agents', async () => {
  const oversizedBase64 = 'A'.repeat(1_050_000);
  const result = await slotCaptureScreenshot(
    { slotId: 'worker-a-ios-1' },
    makeDeps([makeSlotSource()], {
      sendNodeRequest: async () => ({
        data: oversizedBase64,
        width: 1440,
        height: 3120,
        timestamp: 123,
      }),
    }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.unavailableReason, /exceeds the inline transfer limit/i);
  }
});
