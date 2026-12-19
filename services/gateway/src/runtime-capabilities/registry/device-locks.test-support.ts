// Two modelled devices for the device-lock suites: the real registry, store and window engine, with
// every host step and provider hook recorded and stoppable.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { type Principal, sharedDevicePhysicalId, type SlotSharedDevice } from '@farmslot/protocol';

import type { RuntimeCapabilityRegistry } from '../registry.js';
import {
  acquireShared,
  DEVICE,
  DeviceModel,
  POLICY,
  sharedEntry,
  sharedFixture,
} from '../shared-devices/fixture.test-support.js';
import type { SharedDeviceHostAdapter } from '../shared-devices/handoff.js';
import { openWindows } from '../shared-devices/windows.js';
import type { RuntimeCapabilityStore } from '../store.js';

export const OTHER: SlotSharedDevice = {
  ...DEVICE,
  sharedId: 'ios-sim-2',
  physicalId: sharedDevicePhysicalId('m', 'ios-simulator', 'SIM-2'),
  identity: { simulator: 'SIM-2' },
};
const deviceOf = (slotId: string) => (slotId === 'slot-c' ? OTHER : DEVICE);
export const ADMIN: Principal = {
  id: 'boss',
  subject: { type: 'person', displayName: 'boss' },
  roles: [{ role: 'admin', scope: { kind: 'global' } }],
};
export const refusedWith = (code: string) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === code;

/** Stops whoever reaches it until the test opens it. */
export function gate() {
  let reached!: () => void;
  let open!: () => void;
  const arrival = new Promise<void>((resolve) => (reached = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    arrival,
    open,
    pass: () => {
      reached();
      return opened;
    },
  };
}

/** slot-a and slot-b share one device, slot-c has another. Every host step and hook is recorded. */
export async function twoDevices(t: TestContext) {
  const fx = await sharedFixture(t);
  const models = new Map([
    [DEVICE.physicalId, fx.device],
    [OTHER.physicalId, new DeviceModel()],
  ]);
  /** `<step>` on the first device, `other:<step>` on the second, `<slot>:<hook>` for a provider. */
  const gates = new Map<string, ReturnType<typeof gate>>();
  /** Slots whose configuration no longer loads. */
  const broken = new Set<string>();
  const busy = new Map<string, number>();
  const overlaps: string[] = [];
  const on = async <T>(physicalId: string, name: string, work: () => Promise<T>): Promise<T> => {
    const now = (busy.get(physicalId) ?? 0) + 1;
    busy.set(physicalId, now);
    if (now > 1) overlaps.push(name);
    try {
      await gates.get(name)?.pass();
      return await work();
    } finally {
      busy.set(physicalId, busy.get(physicalId)! - 1);
    }
  };
  const named = (physicalId: string, step: string) =>
    physicalId === OTHER.physicalId ? `other:${step}` : step;
  const adapterOf = (physicalId: string) => models.get(physicalId)!.adapter();
  const adapter: SharedDeviceHostAdapter = {
    runStep: (step, context) => {
      const id = context.device.physicalId;
      return on(id, named(id, step.step), () => adapterOf(id).runStep(step, context));
    },
    check: (check, context) => {
      const id = context.device.physicalId;
      return on(id, named(id, check.check), () => adapterOf(id).check(check, context));
    },
    clearMarker: (context) => {
      const id = context.device.physicalId;
      return on(id, named(id, 'clear-marker'), () => adapterOf(id).clearMarker(context));
    },
  };
  const open = (store?: RuntimeCapabilityStore) =>
    fx.open(store, {
      catalogForSlot: async (slotId) => {
        if (broken.has(slotId)) throw new Error(`${slotId} does not load`);
        const device = deviceOf(slotId);
        const entry = sharedEntry();
        entry.cost.resources[0]!.id = device.physicalId;
        return {
          slotId,
          project: 'pack',
          machine: 'm',
          capabilities: [entry],
          sharedDevice: { device, policy: POLICY, metroPort: 8081 },
        };
      },
      runAction: async (slotId, action, _parameters, _declared, runId) => {
        const hook = action.kind === 'slot-action' ? action.actionId : action.action;
        const id = deviceOf(slotId).physicalId;
        return on(id, `${slotId}:${hook}`, async () => {
          if (hook.endsWith('.acquire') && runId) models.get(id)!.install(runId);
          if (hook.endsWith('.release') && models.get(id)!.forced.get('stop') === 'fail')
            return { ok: false, unavailable: true, detail: 'node unreachable' };
          if (hook.endsWith('.health') && models.get(id)!.forced.get('health') === 'fail')
            return { ok: false, detail: 'provider is down' };
          return { ok: true };
        });
      },
      sharedDevices: {
        adapter,
        slotEpochFor: () => 1,
        authorityForRun: (runId) => ({
          kind: 'principal',
          principalId: `principal-${runId}`,
          principalGeneration: 1,
        }),
      },
    });
  const hold = (name: string) => {
    const at = gate();
    gates.set(name, at);
    return at;
  };
  return { ...fx, other: models.get(OTHER.physicalId)!, open, hold, overlaps, broken };
}

/** A person's control of slot-a's window, which is what an install needs. */
export async function controlled(registry: RuntimeCapabilityRegistry) {
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  const window = openWindows(await registry.snapshot()).find(({ slotId }) => slotId === 'slot-a')!;
  await registry.beginControlOverride(window.id, {
    controlId: 'control-1',
    principalId: 'principal-run-a',
    principalGeneration: '1',
    takenAt: '2026-12-19T00:00:00.000Z',
    reason: 'test',
    handoffEpoch: window.handoffEpoch,
    fence: 'held',
  });
  return window;
}

export const install = (
  registry: RuntimeCapabilityRegistry,
  windowId: string,
  build: () => Promise<{ ok: true } | { ok: false; reason: string }>,
) => registry.installInControlledWindow({ windowId, controlId: 'control-1', install: build });
