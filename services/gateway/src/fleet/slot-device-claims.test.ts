// The real capability registry and device guard decide who may stop a daemon; only slot config, the
// slot row and the program that runs on the node are fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, mock, test, type TestContext } from 'node:test';

import type { SimulatorClaimResult } from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';
import type { RuntimeCapabilityCatalogEntry } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { RuntimeCapabilityRegistry } from '../runtime-capabilities/registry.js';
import { RuntimeCapabilityStore } from '../runtime-capabilities/store.js';

let requests: unknown[] = [];
let answer: () => SimulatorClaimResult | Promise<SimulatorClaimResult>;
let row: Record<string, unknown> | null;
let slot: { platform: string; resourceVars: Record<string, string> };
let registry: RuntimeCapabilityRegistry;

const realProgram = await import('../host-services/node-program.js');
mock.module('../host-services/node-program.js', {
  namedExports: {
    ...realProgram,
    runNodeProgram: async (_vars: unknown, source: string, request: unknown) => {
      assert.match(source, /export async function main/);
      requests.push(request);
      return answer();
    },
  },
});
const realCore = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...realCore,
    readSlotRow: async () => row,
    loadSlotVars: async (slotId: string) => ({
      slotId,
      projectName: 'mm',
      machineEnv: { PROVIDER_ROOT: '/pins/provider' },
      ...slot,
    }),
    loadProjectVars: async () => ({
      projectJson: { recipe: { provider: { root: { env: 'PROVIDER_ROOT' } } } },
    }),
  },
});
const realCapabilities = await import('../methods/runtime-capabilities.js');
mock.module('../methods/runtime-capabilities.js', {
  namedExports: { ...realCapabilities, getRuntimeCapabilityRegistry: () => registry },
});
const { releaseIdleSlotDeviceClaims, releaseSlotDeviceClaims } =
  await import('./slot-device-claims.js');

const DEVICE = {
  id: 'device',
  project: 'fixture',
  label: 'device',
  version: '1',
  dependencies: [],
  sharePolicy: 'exclusive',
  actions: {
    acquire: { kind: 'slot-action', actionId: 'device.acquire' },
    health: { kind: 'slot-action', actionId: 'device.health' },
    release: { kind: 'slot-action', actionId: 'device.release' },
  },
  releaseEffects: [],
  provenance: { project: 'fixture', providerId: 'device', version: '1', digest: 'fixture' },
  availability: { state: 'available' },
  parameters: { type: 'object', properties: { simulator: { type: 'string' } } },
  cost: { class: 'low', resources: [{ id: 'simulator', kind: 'device', access: 'exclusive' }] },
} satisfies RuntimeCapabilityCatalogEntry;

/** `mm-1` configures sim-1 and `mm-2` configures sim-2, on one machine. */
async function useRegistry(t: TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'slot-device-claims-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const catalog = [DEVICE];
  registry = new RuntimeCapabilityRegistry({
    store: new RuntimeCapabilityStore(path.join(directory, 'leases.json')),
    catalogForSlot: async (slotId) => ({ slotId, project: 'fixture', capabilities: catalog }),
    runAction: async () => ({ ok: true }),
    assertTargetAvailable: (input) =>
      realCapabilities.assertDeviceTargetAvailable(input, {
        loadSlotVars: async (slotId) => ({
          machine: 'host',
          resourceVars: { simulator: slotId.replace('mm', 'sim') },
        }),
        catalogForSlot: async () => ({ capabilities: catalog }),
      }),
  });
}

const acquire = (slotId: string, ownerRunId: string, simulator: string) =>
  registry.acquire({
    slotId,
    capabilityId: 'device',
    ownerRunId,
    parameters: { simulator },
    proofRequirement: { capabilityId: 'device', reason: 'fixture', mode: 'state' },
  });

beforeEach(async (t) => {
  requests = [];
  row = { slot: 'mm-1', agent: 'idle' };
  slot = { platform: 'ios', resourceVars: { simulator: 'sim-1' } };
  answer = () => ({ outcome: 'free', stopped: [42] });
  await useRegistry(t as TestContext);
});

test("the slot's simulator is freed with the pool's provider root", async () => {
  const steps: string[] = [];
  const step = (_phase: string, detail: string) => steps.push(detail);
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a', { step }), null);
  assert.deepEqual(requests, [
    { simulator: 'sim-1', providerRootEnv: 'PROVIDER_ROOT', providerRoot: '/pins/provider' },
  ]);
  assert.deepEqual(steps, ['stopped daemon 42; sim-1 free']);
});

test('a slot without an iOS simulator runs nothing', async () => {
  slot = { platform: 'android', resourceVars: { simulator: 'sim-1' } };
  await releaseSlotDeviceClaims('mm-1', 'run-a');
  slot = { platform: 'ios', resourceVars: {} };
  await releaseSlotDeviceClaims('mm-1', 'run-a');
  assert.deepEqual(requests, []);
});

test('a claim that stays and an unreachable node are reported, never thrown', async () => {
  answer = () => ({ outcome: 'held', stopped: [], detail: 'daemon 42 also holds another device' });
  const held = await releaseSlotDeviceClaims('mm-1', 'run-a');
  assert.equal(held, 'daemon 42 also holds another device');
  answer = () => Promise.reject(new Error('node offline'));
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a'), 'node offline');
  answer = () => ({ outcome: 'skipped', stopped: [], detail: 'agent-device is not installed' });
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a', { strict: true }), null);
  // Only a full reset must know: elsewhere an old agent-device that lists no claims is no news.
  answer = () => ({ outcome: 'skipped', stopped: [], detail: 'no claims', uninspected: true });
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a'), null);
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a', { strict: true }), 'no claims');
});

test('another slot that leases the simulator keeps its daemon', async () => {
  assert.equal((await acquire('mm-2', 'run-b', 'sim-1')).ok, true);
  assert.match((await releaseSlotDeviceClaims('mm-1', 'run-a')) ?? '', /mm-2/);
  assert.deepEqual(requests, []);
});

test('no slot acquires the simulator while its daemon is being stopped', async () => {
  let refused: Awaited<ReturnType<typeof acquire>> | undefined;
  answer = async () => {
    refused = await acquire('mm-2', 'run-b', 'sim-1');
    return { outcome: 'free', stopped: [42] };
  };
  assert.equal(await releaseSlotDeviceClaims('mm-1', 'run-a'), null);
  assert.equal(refused?.ok, false);
  assert.equal((await acquire('mm-2', 'run-b', 'sim-1')).ok, true, 'free once it is done');
});

test('a teardown queued behind another control says so, and stops nothing once it lost the slot', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const steps: string[] = [];
  let owned = true;
  let finish = () => {};
  const booting = new Promise<void>((resolve) => (finish = resolve));
  let started = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const boot = registry.withSlotResourceShutdown('mm-1', 'run-a', 'ios-sim', true, () => {
    started();
    return booting;
  });
  await running;
  const freed = releaseSlotDeviceClaims('mm-1', 'run-a', {
    step: (_phase, detail) => steps.push(detail),
    owns: async () => owned,
  });
  t.mock.timers.tick(10_000);
  assert.match(steps[0] ?? '', /^Waiting to free the simulator/);
  owned = false;
  finish();
  await boot;
  assert.match((await freed) ?? '', /the slot is in use/);
  assert.deepEqual(requests, []);
  const reported = steps.length;
  t.mock.timers.tick(10_000);
  assert.equal(steps.length, reported, 'the heartbeat ends with the call');
});

for (const [name, fields] of [
  ['a working agent', { agent: 'working' }],
  ['a paused or gated run', { current_run_id: 'other' }],
  ['a pending handoff', { handoff_run_id: 'other' }],
  [
    'a manual reservation',
    { manual_reservation: { sessionId: 's', executionNodeId: 'n', claimedAt: '2026-12-28' } },
  ],
] as [string, Record<string, unknown>][])
  test(`a prepare leaves the device session of ${name} alone`, async () => {
    row = { slot: 'mm-1', agent: 'idle', ...fields };
    await releaseIdleSlotDeviceClaims('mm-1', 'run-a', () => undefined);
    assert.deepEqual(requests, []);
  });

test('a prepare frees an idle slot, its own run included, and nothing it cannot read', async () => {
  const prepare = () => releaseIdleSlotDeviceClaims('mm-1', 'run-a', () => undefined);
  await prepare();
  row = { slot: 'mm-1', agent: 'idle', current_run_id: 'run-a' };
  await prepare();
  assert.equal(requests.length, 2);
  row = null;
  await prepare();
  row = { slot: 'mm-1', agent: 'idle' };
  assert.equal((await acquire('mm-1', 'run-a', 'sim-1')).ok, true);
  await prepare();
  assert.equal(requests.length, 2, 'a lease on the slot refuses too');
});
