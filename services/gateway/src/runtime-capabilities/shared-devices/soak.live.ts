// ADR-080 Part B Lean V1 (LV1-4 / B8.10): real-device isolation soak.
//
// Drives the REAL registry, store, window engine and simctl host adapter
// against a THROWAWAY iOS simulator this run creates and deletes, so no slot's
// device is ever touched. Two borrowers on two slots with distinct Metro ports
// alternate on one `$shared` simulator, each installing its own build of a
// tiny test app and writing wallet data into its container.
//
//   10a  seeded negative control: residual wallet data with no marker is left
//        on the device first; the trusted preflight must quarantine it before
//        borrower B's build is installed (expected; not counted as carryover).
//   10b  >= 20 alternating foreign handoffs: every borrower must find the app
//        container empty of the other borrower's data (zero exposure) and every
//        handoff must end with a clean outgoing receipt.
//
// Run:  FARMSLOT_SHARED_SOAK=1 [FARMSLOT_SHARED_SOAK_HANDOFFS=20] \
//       TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --test \
//       src/runtime-capabilities/shared-devices/soak.live.ts
//
// The Android leg (one dedicated physical device) needs a dedicated, idle
// device and an APK: it is not automated here.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { RuntimeCapabilityStore } from '../store.js';

import { sharedEntry } from './fixture.test-support.js';
import { createSharedDeviceHostAdapter, type HostExec } from './host-adapter.js';
import { latestHandoff } from './windows.js';

const BUNDLE = 'io.farmslot.soak';
const HANDOFFS = Number(process.env.FARMSLOT_SHARED_SOAK_HANDOFFS ?? 20);
const PORTS: Record<string, number> = { 'slot-a': 18_481, 'slot-b': 18_482 };

function sh(command: string, timeout = 120_000): Promise<{ stdout: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], { timeout, maxBuffer: 32 << 20 }, (error, stdout) => {
      const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
      resolve({ stdout, exitCode: code });
    });
  });
}

async function must(command: string): Promise<string> {
  const result = await sh(command);
  assert.equal(result.exitCode, 0, `command failed: ${command}`);
  return result.stdout.trim();
}

/** A minimal simulator app: a C `main` that sleeps, one build per borrower. */
async function buildApp(dir: string, version: string): Promise<string> {
  const app = path.join(dir, `Soak-${version}.app`);
  await must(`mkdir -p '${app}'`);
  await writeFile(path.join(dir, 'main.c'), 'int main(void){for(;;){} return 0;}\n');
  await must(
    `xcrun --sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=17.0 ` +
      `-o '${app}/Soak' '${dir}/main.c'`,
  );
  await writeFile(
    path.join(app, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${BUNDLE}</string>
<key>CFBundleExecutable</key><string>Soak</string>
<key>CFBundleName</key><string>Soak</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
<key>MinimumOSVersion</key><string>17.0</string>
<key>UIDeviceFamily</key><array><integer>1</integer></array>
</dict></plist>
`,
  );
  await must(`codesign -s - '${app}' >/dev/null 2>&1 || true`);
  return app;
}

const POLICY: RuntimeCapabilityIsolationPolicy = {
  id: 'soak',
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

test(
  'LV1-4: iOS simulator soak, 10a negative control then alternating foreign handoffs',
  { skip: process.env.FARMSLOT_SHARED_SOAK !== '1' && 'set FARMSLOT_SHARED_SOAK=1' },
  async (t) => {
    const work = await mkdtemp(path.join(os.tmpdir(), 'shared-device-soak-'));
    const udid = await must(
      `xcrun simctl create farmslot-soak-${process.pid} com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro`,
    );
    const servers: Server[] = [];
    t.after(async () => {
      for (const server of servers) server.close();
      await sh(`xcrun simctl shutdown ${udid}; xcrun simctl delete ${udid}`);
      await rm(work, { recursive: true, force: true });
    });
    await must(`xcrun simctl boot ${udid} && xcrun simctl bootstatus ${udid} -b >/dev/null`);
    const builds = {
      'run-a': await buildApp(work, '1.0.a'),
      'run-b': await buildApp(work, '1.0.b'),
    };
    // Each borrower's Metro endpoint, so `endpoint-bound` checks a real listener.
    for (const port of Object.values(PORTS)) {
      servers.push(
        await new Promise((ok) => {
          const s = createServer().listen(port, '127.0.0.1', () => ok(s));
        }),
      );
    }

    const device: SlotSharedDevice = {
      resourceId: 'ios-sim',
      sharedId: 'soak-sim',
      deviceClass: 'ios-simulator',
      physicalId: sharedDevicePhysicalId(os.hostname(), 'ios-simulator', udid),
      identity: { simulator: udid },
      isolation: 'soak',
    };
    const exposures: string[] = [];
    const installs: string[] = [];
    const exec: HostExec = (_slot, command, timeout) =>
      sh(command, timeout).then((result) => ({ ...result, stderr: '' }));
    const owners = new Map<string, string>();
    let nextId = 0;
    const registry = new RuntimeCapabilityRegistry({
      store: new RuntimeCapabilityStore(path.join(work, 'leases.json')),
      catalogForSlot: async (slotId) => ({
        slotId,
        project: 'soak',
        capabilities: [
          {
            ...sharedEntry(),
            cost: {
              class: 'low',
              resources: [
                { id: device.physicalId, access: 'exclusive', kind: 'device', scope: 'fleet' },
              ],
            },
          },
        ],
        sharedDevice: { device, policy: POLICY, metroPort: PORTS[slotId] },
      }),
      runAction: async (_slotId, action, _parameters, _declared, ownerRunId) => {
        const name = action.kind === 'slot-action' ? action.actionId : action.action;
        // The shipped ios-simulator release hook shuts the simulator down, so
        // every outgoing leg here starts from a shut-down device.
        if (name.endsWith('.release')) {
          await must(`xcrun simctl shutdown ${udid}`);
          assert.match(await must(`xcrun simctl list devices | grep ${udid}`), /Shutdown/);
          return { ok: true };
        }
        if (!name.endsWith('.acquire') || !ownerRunId) return { ok: true };
        const borrower = owners.get(ownerRunId)!;
        await must(`xcrun simctl bootstatus ${udid} -b`);
        // The borrower's own build; then read what its code could see.
        await must(`xcrun simctl install ${udid} '${builds[borrower as keyof typeof builds]}'`);
        installs.push(borrower);
        const data = await must(`xcrun simctl get_app_container ${udid} ${BUNDLE} data`);
        const seen = await must(`mkdir -p '${data}/Documents' && ls '${data}/Documents'`);
        for (const file of seen.split('\n').filter(Boolean)) {
          if (!file.startsWith(borrower)) exposures.push(`${ownerRunId} saw ${file}`);
        }
        await writeFile(path.join(data, 'Documents', `${borrower}-${ownerRunId}.wallet`), 'secret');
        return { ok: true };
      },
      sharedDevices: {
        adapter: createSharedDeviceHostAdapter(exec),
        slotEpochFor: () => 0,
        authorityForRun: (runId) => ({
          kind: 'principal',
          principalId: runId,
          principalGeneration: 0,
        }),
      },
      leaseId: () => `lease-${++nextId}`,
    });
    const acquire = (slotId: string, runId: string, borrower: string) => {
      owners.set(runId, borrower);
      return registry.acquire({
        slotId,
        capabilityId: 'sim-app',
        ownerRunId: runId,
        proofRequirement: { capabilityId: 'sim-app', reason: 'soak', mode: 'state' },
      });
    };

    // 10a: residual wallet data with no marker, left by a plain app run.
    await must(`xcrun simctl install ${udid} '${builds['run-a']}'`);
    const residue = await must(`xcrun simctl get_app_container ${udid} ${BUNDLE} data`);
    await must(
      `mkdir -p '${residue}/Documents' && echo leaked > '${residue}/Documents/residue.wallet'`,
    );
    const control = await acquire('slot-b', 'control-b', 'run-b');
    assert.equal(control.ok, false, '10a: the seeded device must not be admitted');
    assert.equal(latestHandoff(await registry.snapshot(), device.physicalId)?.state, 'quarantined');
    assert.deepEqual(installs, [], "10a: B's build was never installed");
    const cleaned = await registry.retryCleanSharedDevice({
      slotId: 'slot-b',
      physicalId: device.physicalId,
      actor: {
        kind: 'principal',
        principal: {
          id: 'admin',
          subject: { type: 'person', displayName: 'admin' },
          roles: [{ role: 'admin', scope: { kind: 'global' } }],
        },
      },
      currentGeneration: () => 0,
    });
    assert.equal(cleaned, 'clean', '10a: retry-clean runs the full floor');

    // 10b: alternating foreign handoffs.
    for (let index = 0; index < HANDOFFS; index++) {
      const borrower = index % 2 === 0 ? 'run-a' : 'run-b';
      const slotId = index % 2 === 0 ? 'slot-a' : 'slot-b';
      const runId = `${borrower}-${index}`;
      const result = await acquire(slotId, runId, borrower);
      assert.equal(
        result.ok,
        true,
        `handoff ${index}: ${!result.ok ? result.conflict.reason : ''}`,
      );
      await registry.release({ slotId, ownerRunId: runId });
      const handoff = latestHandoff(await registry.snapshot(), device.physicalId);
      assert.equal(handoff?.state, 'clean', `handoff ${index} ends clean`);
      assert.ok(handoff?.outgoing?.receipt, `handoff ${index} has an outgoing receipt`);
    }
    assert.deepEqual(exposures, [], 'zero exposure across every foreign handoff');
    assert.equal(installs.length, HANDOFFS);
    t.diagnostic(`10a quarantined as expected; ${HANDOFFS} handoffs clean; exposures 0`);
  },
);
