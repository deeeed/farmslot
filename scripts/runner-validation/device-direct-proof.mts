// Live proof for a device no slot has, over real WebSockets: the real gateway and node, and one
// throwaway simulator. The farm's own slots name another throwaway simulator, so the fence of a
// slot's device is checked in the same run. No model turns, no pool device.
//
//   FARMSLOT_DEVICE_PROOF_UDID=<slot sim> FARMSLOT_DEVICE_PROOF_FREE_UDID=<free sim, shut down> \
//   TSX_TSCONFIG_PATH=services/gateway/tsconfig.json \
//   node --import tsx --test --test-force-exit scripts/runner-validation/device-direct-proof.mts
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  decodeStreamFrameV2,
  type DeviceControlTakeOverResult,
  type DeviceToolResult,
  directDeviceBinding,
  Methods,
} from '@farmslot/protocol';

import {
  ended,
  IDLE_RUN,
  person,
  refuses,
  TAP,
  unprovenWorker,
  until,
} from './device-control-people.mts';
import { connect, MACHINE, SLOT, startDeviceStack } from './device-control-stack.mts';

const udid = process.env.FARMSLOT_DEVICE_PROOF_UDID ?? '';
const free = process.env.FARMSLOT_DEVICE_PROOF_FREE_UDID ?? '';
const out = process.env.FARMSLOT_DEVICE_PROOF_OUT;
const DIRECT = directDeviceBinding(MACHINE, { key: 'udid', value: free });
const ALIAS = { slotId: SLOT.alias, resourceId: 'ios-sim' };

test(
  'a device no slot has is streamed and touched; a slot device keeps its fence',
  { skip: !(udid && free) && 'set FARMSLOT_DEVICE_PROOF_*', timeout: 280_000 },
  async (t) => {
    const stack = await startDeviceStack({ udid, serial: 'emulator-5998', iosApp: '/none' });
    t.after(() => stack.stop());
    const open = async (who: 'owner' | 'other') =>
      person(stack, await connect(stack.url, (await stack.people[who].signIn()).accessToken), udid);
    const owner = await open('owner');
    const other = await open('other');
    const step = async (name: string, run: () => Promise<unknown>) => {
      const from = performance.now();
      const detail = await run();
      console.log(`ok ${name}`, Math.round(performance.now() - from), JSON.stringify(detail ?? ''));
    };
    const listed = async () => (await owner.fleet()).find((d) => d.canonicalId === free)!;

    await step('the fleet offers only the free simulator directly', async () => {
      assert.deepEqual((await listed()).direct, DIRECT);
      assert.deepEqual((await listed()).activeRuns, []);
      const owned = await owner.simulator();
      assert.equal(owned.direct, undefined);
      assert.ok(owned.activeRuns?.length, 'the runs on its slots are named');
    });

    await step('a slot device is refused under its own identity', async () => {
      const around = directDeviceBinding(MACHINE, { key: 'udid', value: udid });
      await refuses(owner.takeOver(around), 'STALE_CONTROL_EPOCH');
      await assert.rejects(
        owner.client.call(Methods.STREAM_SUBSCRIBE, { ...around, protocolVersion: 2 }),
        /belongs to proof-/,
      );
    });

    /** What the device itself shows, through the one tool that needs no control. */
    const save = async (name: string) => {
      const shot: DeviceToolResult = await owner.tool(DIRECT, undefined, { tool: 'screenshot' });
      assert.ok(shot.image?.width);
      if (out)
        await writeFile(path.join(out, `${name}.png`), Buffer.from(shot.image.data, 'base64'));
      return shot.image.data;
    };
    /** A busy host can be too slow to list its processes in 5 s, which rightly refuses control. */
    const takeAlias = async (tries = 4): Promise<DeviceControlTakeOverResult> => {
      stack.updateRun(stack.runs[SLOT.alias]!, IDLE_RUN);
      try {
        return await owner.takeOver(ALIAS);
      } catch (error) {
        if (tries <= 1 || !/could not be read in time/.test(String(error))) throw error;
        return takeAlias(tries - 1);
      }
    };

    const held = await owner.takeOver(DIRECT);
    await step('control starts off, boots it, and input becomes ready', async () => {
      assert.equal(held.quiescedRunId, undefined);
      assert.equal(held.session.target.shared, false);
      await refuses(other.takeOver(DIRECT), 'DEVICE_FENCED_FOR_HUMAN');
      const { ok, session } = await owner.host(held.session.controlId, { tool: 'boot' });
      assert.equal(ok, true);
      assert.equal(session?.inputCapability, 'ready', session?.inputDetail);
      const now = await listed();
      assert.deepEqual([now.running, now.control?.mine], [true, true]);
    });

    await step('it streams, and a tap on the painted frame is accepted', async () => {
      await owner.client.call(Methods.STREAM_SUBSCRIBE, {
        ...DIRECT,
        protocolVersion: 2,
        tier: 'focus',
      });
      const frame = await until(() => {
        const last = owner.client.frames.at(-1);
        const decoded = last && decodeStreamFrameV2(last);
        return decoded?.geometryTrusted ? decoded : undefined;
      }, 'a trusted frame');
      // Safari, the first of the two apps in a new simulator’s dock.
      const tap = { ...TAP, u: 0.39, v: 0.92 };
      const before = await save('before-tap');
      await owner.input(held.session, frame, tap);
      await owner.input(held.session, frame, { ...tap, phase: 'up' });
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      assert.notEqual(await save('after-tap'), before, 'the tap opened an app');
      await owner.client.call(Methods.STREAM_UNSUBSCRIBE, DIRECT);
      return { width: frame.width, height: frame.height, frames: owner.client.frames.length };
    });

    await step('tools work, and an unpinned build is refused', async () => {
      const dark = { tool: 'dark-mode', enabled: true };
      assert.equal((await owner.tool(DIRECT, held.session.controlId, dark)).ok, true);
      await refuses(
        owner.host(held.session.controlId, { tool: 'install-build', path: '/tmp/x.app' }),
        'SEALED_ARTIFACT_REQUIRED',
      );
      assert.equal((await owner.release(held.session.controlId)).released, true);
    });

    await step('a tool that ends after control was released does not bring it back', async () => {
      const first = await owner.takeOver(DIRECT);
      // Settled into a value, so its refusal cannot surface before it is checked.
      const late = owner.host(first.session.controlId, { tool: 'boot' }).then(
        () => 'it answered',
        (error: unknown) => String(error),
      );
      assert.equal((await owner.release(first.session.controlId)).released, true);
      const next = await other.takeOver(DIRECT);
      assert.match(await late, /CONTROL_NOT_HELD/);
      const light = { tool: 'dark-mode', enabled: false };
      assert.equal((await other.tool(DIRECT, next.session.controlId, light)).ok, true);
      const { session } = await other.host(next.session.controlId, { tool: 'boot' });
      assert.equal(session?.inputCapability, 'ready', session?.inputDetail);
      await other.release(next.session.controlId);
    });

    await step('a slot device still stops its run, and only with consent', async () => {
      for (const slotId of [SLOT.a, SLOT.b])
        stack.updateRun(stack.runs[slotId]!, { status: 'paused' });
      stack.updateRun(stack.runs[SLOT.alias]!, IDLE_RUN);
      await refuses(owner.takeOver({ ...ALIAS, expectIdle: true }), 'DEVICE_IN_USE');
      assert.equal((await owner.run(SLOT.alias)).status, 'monitoring');
      const taken = await takeAlias();
      assert.equal(taken.quiescedRunId, stack.runs[SLOT.alias]);
      assert.equal((await owner.run(SLOT.alias)).status, 'paused');
      await refuses(other.takeOver(ALIAS), 'DEVICE_FENCED_FOR_HUMAN');
      const boot = await owner.client.call(Methods.RESOURCE_CONTROL, { ...ALIAS, action: 'boot' });
      assert.match(JSON.stringify(boot), /"ok":false.*DEVICE_FENCED_FOR_HUMAN/);
      await owner.release(taken.session.controlId);
    });

    await step('a finished run is not asked about, and keeps its proofs', async () => {
      stack.updateRun(stack.runs[SLOT.alias]!, { status: 'done' });
      const records = async () => (await owner.run(SLOT.alias)).humanInterventions?.length;
      const before = await records();
      const taken = await owner.takeOver({ ...ALIAS, expectIdle: true });
      assert.equal(taken.quiescedRunId, undefined);
      assert.equal(await records(), before);
      await owner.release(taken.session.controlId);
      // The run is over, but nobody can tell that of its worker: that takes consent again.
      const runId = stack.runs[SLOT.alias]!;
      const { steps } = await owner.run(SLOT.alias);
      stack.updateRun(runId, { ...unprovenWorker(runId, steps), status: 'done' });
      await refuses(owner.takeOver({ ...ALIAS, expectIdle: true }), 'DEVICE_IN_USE');
      assert.equal(await records(), before);
    });

    await step('a slot that starts to use the device ends direct control and video', async () => {
      const again = await owner.takeOver(DIRECT);
      const watch = { ...DIRECT, protocolVersion: 2 };
      const seen = owner.client.frames.length;
      await owner.client.call(Methods.STREAM_SUBSCRIBE, watch);
      await until(() => owner.client.frames.length > seen || undefined, 'a frame');
      await stack.adoptSimulator(SLOT.android, free);
      // Any slot change makes the gateway look; a tool call asks as well.
      await refuses(
        owner.tool(DIRECT, again.session.controlId, { tool: 'dark-mode', enabled: true }),
        'STALE_CONTROL_EPOCH',
      );
      await ended(owner, 'stale-target');
      await refuses(owner.takeOver(DIRECT), 'STALE_CONTROL_EPOCH');
      await assert.rejects(owner.client.call(Methods.STREAM_SUBSCRIBE, watch), /belongs to proof-/);
      const last = owner.client.frames.length;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.equal(owner.client.frames.length, last, 'no picture after the slot took it');
    });
  },
);
