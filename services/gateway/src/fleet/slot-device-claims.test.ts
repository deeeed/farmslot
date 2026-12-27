import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { SimulatorClaimResult } from '@farmslot/agent-runtime/scripts/agent-device-claims.mjs';

import type { SlotVars } from '../core/config.js';

let requests: unknown[] = [];
let answer: () => SimulatorClaimResult;
let agent = 'idle';

const realProgram = await import('../host-services/node-program.js');
mock.module('../host-services/node-program.js', {
  namedExports: {
    ...realProgram,
    runNodeProgram: async (_vars: SlotVars, source: string, request: unknown) => {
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
    readSlotField: async () => agent,
    loadProjectVars: async () => ({
      projectJson: { recipe: { provider: { root: { env: 'PROVIDER_ROOT' } } } },
    }),
  },
});
const { releaseIdleSlotDeviceClaims, releaseSlotDeviceClaims } =
  await import('./slot-device-claims.js');

const slot = (overrides: Partial<SlotVars> = {}) =>
  ({
    slotId: 'mm-1',
    projectName: 'mm',
    platform: 'ios',
    resourceVars: { simulator: 'sim-1' },
    machineEnv: { PROVIDER_ROOT: '/pins/provider' },
    ...overrides,
  }) as SlotVars;

beforeEach(() => {
  requests = [];
  agent = 'idle';
  answer = () => ({ outcome: 'free', stopped: [42] });
});

test("the slot's simulator is freed with the pool's provider root", async () => {
  const steps: string[] = [];
  assert.equal(await releaseSlotDeviceClaims(slot(), (_phase, detail) => steps.push(detail)), null);
  assert.deepEqual(requests, [
    { simulator: 'sim-1', providerRootEnv: 'PROVIDER_ROOT', providerRoot: '/pins/provider' },
  ]);
  assert.deepEqual(steps, ['stopped daemon 42; sim-1 free']);
});

test('a slot without an iOS simulator runs nothing', async () => {
  await releaseSlotDeviceClaims(slot({ platform: 'android' }));
  await releaseSlotDeviceClaims(slot({ resourceVars: {} }));
  assert.deepEqual(requests, []);
});

test('a claim that stays and an unreachable node are reported, never thrown', async () => {
  answer = () => ({ outcome: 'held', stopped: [], detail: 'daemon 42 also holds another device' });
  assert.equal(await releaseSlotDeviceClaims(slot()), 'daemon 42 also holds another device');
  answer = () => {
    throw new Error('node offline');
  };
  assert.equal(await releaseSlotDeviceClaims(slot()), 'node offline');
  answer = () => ({ outcome: 'skipped', stopped: [], detail: 'agent-device is not installed' });
  assert.equal(await releaseSlotDeviceClaims(slot()), null);
});

test('a prepare leaves the device session of a working agent alone', async () => {
  agent = 'working';
  await releaseIdleSlotDeviceClaims(slot(), () => undefined);
  assert.deepEqual(requests, []);
  agent = 'idle';
  await releaseIdleSlotDeviceClaims(slot(), () => undefined);
  assert.equal(requests.length, 1);
});
