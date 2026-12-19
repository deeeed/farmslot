// A controlled install on a real simulator, with a release of the same device asked for half-way.
//
// The real registry, store, window engine and simctl host adapter, over two THROWAWAY simulators
// this run creates and deletes. The release hook is the shipped one's shape: it powers the
// simulator off. While the cleanup, a real build and the checks after it run on the first device:
//
//   - the release waits, and the simulator stays booted until the readmission has its receipt;
//   - the second device is leased and released at its own speed;
//   - then the power-off happens, the new build is cleaned off, and the next borrower gets in.
//
// Run:  FARMSLOT_DEVICE_LOCK_LIVE=1 TSX_TSCONFIG_PATH=tsconfig.json \
//       node --import tsx --test src/runtime-capabilities/registry/device-locks.live.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  type RuntimeCapabilityIsolationPolicy,
  sharedDevicePhysicalId,
  type SlotSharedDevice,
} from '@farmslot/protocol';

import { RuntimeCapabilityRegistry } from '../registry.js';
import { sharedEntry } from '../shared-devices/fixture.test-support.js';
import { createSharedDeviceHostAdapter } from '../shared-devices/host-adapter.js';
import { latestHandoff, openWindows } from '../shared-devices/windows.js';
import { RuntimeCapabilityStore } from '../store.js';

const BUNDLE = 'io.farmslot.devicelock';
const POLICY: RuntimeCapabilityIsolationPolicy = {
  id: 'device-lock',
  requiresDedicated: true,
  outgoing: [
    { step: 'clear-app-data', bundleIds: [BUNDLE] },
    { step: 'uninstall-app', bundleIds: [BUNDLE] },
  ],
  postconditions: [
    { check: 'apps-absent', bundleIds: [BUNDLE] },
    { check: 'stores-empty' },
    { check: 'no-lease-port-mappings' },
    { check: 'device-healthy' },
  ],
  incoming: [
    { check: 'trusted-preflight' },
    { check: 'marker-absent' },
    { check: 'marker-written' },
    { check: 'endpoint-bound', expect: 'borrower-metro-port' },
  ],
};

function sh(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], { timeout: 180_000 }, (error, stdout, stderr) => {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ stdout, stderr, exitCode });
    });
  });
}

async function must(command: string): Promise<string> {
  const { stdout, stderr, exitCode } = await sh(command);
  assert.equal(exitCode, 0, `${command}: ${stderr}`);
  return stdout.trim();
}

/** A simulator app that only sleeps; its version says whose build is installed. */
async function buildApp(dir: string, version: string): Promise<string> {
  const app = path.join(dir, version, 'Lock.app');
  await mkdir(app, { recursive: true });
  const source = path.join(dir, version, 'main.c');
  await writeFile(source, '#include <unistd.h>\nint main(void){for(;;)sleep(1);}\n');
  await must(
    `xcrun --sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=17.0 -o '${app}/Lock' '${source}'`,
  );
  const entries = {
    CFBundleIdentifier: BUNDLE,
    CFBundleExecutable: 'Lock',
    CFBundleName: 'Lock',
    CFBundlePackageType: 'APPL',
    CFBundleVersion: version,
    CFBundleShortVersionString: version,
    MinimumOSVersion: '17.0',
  };
  const body = Object.entries(entries).map(([k, v]) => `<key>${k}</key><string>${v}</string>`);
  await writeFile(
    path.join(app, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${body.join('')}` +
      '<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array></dict></plist>',
  );
  await must(`codesign -s - '${app}'`);
  return app;
}

async function listen(): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, port: address.port };
}

test(
  'a release asked for mid-install waits, then powers the device off and hands it on clean',
  {
    skip: process.env.FARMSLOT_DEVICE_LOCK_LIVE !== '1' && 'set FARMSLOT_DEVICE_LOCK_LIVE=1',
    timeout: 400_000,
  },
  async (t) => {
    const work = await mkdtemp(path.join(os.tmpdir(), 'device-locks-'));
    const udids: string[] = [];
    const { server, port } = await listen();
    t.after(async () => {
      server.close();
      await Promise.all(
        udids.map((udid) => sh(`xcrun simctl shutdown ${udid}; xcrun simctl delete ${udid}`)),
      );
      await rm(work, { recursive: true, force: true });
    });
    for (const name of ['a', 'b']) {
      udids.push(
        await must(
          `xcrun simctl create farmslot-lock-${process.pid}-${name} com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro`,
        ),
      );
    }
    const [first, second] = udids as [string, string];
    const [, , buildA, buildB, rebuilt] = await Promise.all([
      ...udids.map((udid) => must(`xcrun simctl bootstatus ${udid} -b`)),
      ...['1.0.1', '1.0.2', '2.0.0'].map((version) => buildApp(work, version)),
    ]);

    const from = performance.now();
    const timeline: Array<{ at: number; what: string }> = [];
    const mark = (what: string) => {
      timeline.push({ at: Math.round(performance.now() - from), what });
    };
    const when = (what: string) => timeline.find((entry) => entry.what === what)?.at;
    const stateOf = async (udid: string) =>
      /\((Booted|Shutdown|Shutting Down)\)/.exec(
        await must(`xcrun simctl list devices | grep ${udid}`),
      )?.[1];
    const installed = async (udid: string) => {
      const app = await sh(`xcrun simctl get_app_container ${udid} ${BUNDLE} app`);
      if (app.exitCode !== 0) return undefined;
      return /<key>CFBundleVersion<\/key><string>([^<]+)/.exec(
        await readFile(path.join(app.stdout.trim(), 'Info.plist'), 'utf8'),
      )?.[1];
    };

    const deviceFor = (slotId: string): SlotSharedDevice => {
      const udid = slotId === 'slot-c' ? second : first;
      return {
        resourceId: 'ios-sim',
        sharedId: `lock-${udid}`,
        deviceClass: 'ios-simulator',
        physicalId: sharedDevicePhysicalId(os.hostname(), 'ios-simulator', udid),
        identity: { simulator: udid },
        isolation: POLICY.id,
      };
    };
    const registry = new RuntimeCapabilityRegistry({
      store: new RuntimeCapabilityStore(path.join(work, 'leases.json')),
      catalogForSlot: async (slotId) => {
        const device = deviceFor(slotId);
        const entry = sharedEntry();
        entry.cost.resources[0]!.id = device.physicalId;
        return {
          slotId,
          project: 'live',
          capabilities: [entry],
          sharedDevice: { device, policy: POLICY, metroPort: port },
        };
      },
      runAction: async (slotId, action) => {
        const hook = action.kind === 'slot-action' ? action.actionId : action.action;
        const udid = deviceFor(slotId).identity.simulator!;
        if (hook.endsWith('.release')) {
          mark(`${slotId} power-off`);
          await must(`xcrun simctl shutdown ${udid}`);
        }
        if (hook.endsWith('.acquire')) {
          await must(`xcrun simctl bootstatus ${udid} -b`);
          await must(`xcrun simctl install ${udid} '${slotId === 'slot-b' ? buildB : buildA}'`);
        }
        return { ok: true };
      },
      sharedDevices: {
        adapter: createSharedDeviceHostAdapter((_slot, command) => sh(command)),
        slotEpochFor: () => 0,
        authorityForRun: (runId) => ({
          kind: 'principal',
          principalId: runId,
          principalGeneration: 0,
        }),
      },
    });
    const acquire = (slotId: string, queueOnConflict = false) =>
      registry.acquire({
        slotId,
        capabilityId: 'sim-app',
        ownerRunId: `run-${slotId}`,
        proofRequirement: { capabilityId: 'sim-app', reason: 'live', mode: 'state' },
        queueOnConflict,
      });
    const release = (slotId: string) => registry.release({ slotId, ownerRunId: `run-${slotId}` });

    assert.equal((await acquire('slot-a')).ok, true);
    const window = openWindows(await registry.snapshot())[0]!;
    await registry.beginControlOverride(window.id, {
      controlId: 'control-1',
      principalId: 'run-slot-a',
      principalGeneration: '0',
      takenAt: new Date().toISOString(),
      reason: 'live',
      handoffEpoch: window.handoffEpoch,
      fence: 'held',
    });

    mark('install asked');
    let released: Promise<unknown> | undefined;
    const result = registry
      .installInControlledWindow({
        windowId: window.id,
        controlId: 'control-1',
        install: async () => {
          mark('build starts');
          assert.equal(await installed(first), undefined, 'the old build was cleaned off');
          released = release('slot-a').then((outcome) => {
            mark('slot-a released');
            return outcome;
          });
          await must(`xcrun simctl install ${first} '${rebuilt}'`);
          assert.equal(await installed(first), '2.0.0');
          assert.equal(await stateOf(first), 'Booted', 'nothing powered it off under the build');
          mark('build ends');
          return { ok: true };
        },
      })
      .then((after) => {
        mark('readmitted');
        return after;
      });
    // The other device, from the moment the first one's cleanup is under way.
    const elsewhereFrom = performance.now();
    assert.equal((await acquire('slot-c')).ok, true);
    const otherLeaseMs = Math.round(performance.now() - elsewhereFrom);
    mark('slot-c leased');
    const queued = await acquire('slot-b', true);
    assert.equal(queued.ok ? '' : queued.conflict.kind, 'scoped-wait');

    const after = await result;
    const receipt = latestHandoff(await registry.snapshot(), after.physicalId)?.incoming?.receipt;
    assert.deepEqual([after.state, after.id], ['ready', window.id]);
    assert.ok(after.handoffEpoch > window.handoffEpoch);
    assert.equal(receipt?.epoch, after.handoffEpoch);
    assert.ok(Object.values(receipt?.checks ?? {}).every((check) => check === 'pass'));

    assert.ok(released, 'the release was asked for during the build');
    assert.equal(((await released) as { ok: boolean }).ok, true);
    assert.ok(when('slot-a power-off')! >= when('readmitted')!, 'powered off only once readmitted');
    const handed = latestHandoff(await registry.snapshot(), after.physicalId);
    assert.equal(handed?.state, 'clean');
    assert.ok(handed?.outgoing?.receipt);

    assert.equal((await acquire('slot-b')).ok, true, 'the next borrower is admitted');
    mark('slot-b leased');
    assert.equal(await installed(first), '1.0.2');
    t.diagnostic(JSON.stringify({ otherLeaseMs, timeline }));
  },
);
