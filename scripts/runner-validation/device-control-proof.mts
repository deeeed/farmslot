// ADR-081 Phase 2-3 proof over real WebSockets: the real gateway and node, a throwaway simulator
// shared by two slots and a throwaway emulator. No model turns, no pool device.
//
//   FARMSLOT_DEVICE_PROOF_UDID=<sim> FARMSLOT_DEVICE_PROOF_SERIAL=emulator-<port> \
//   [FARMSLOT_DEVICE_PROOF_OUT=<dir>] TSX_TSCONFIG_PATH=services/gateway/tsconfig.json \
//   node --import tsx --test --test-force-exit scripts/runner-validation/device-control-proof.mts
// FARMSLOT_DEVICE_PROOF_WORKER=1 adds one real Haiku turn for the fence to interrupt.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import {
  decodeStreamFrameV2,
  type DeviceControlTakeOverResult,
  type DeviceInputEvent,
  type DeviceInventoryFleetResult,
  DeviceMethods,
  type DeviceToolResult,
  type DeviceToolsHostResult,
  Events,
  Methods,
  type Run,
  type RuntimeCapabilityRetryCleanResult,
  type StreamFrameV2,
} from '@farmslot/protocol';

import {
  connect,
  type DeviceStack,
  SLOT,
  type StackClient,
  startDeviceStack,
} from './device-control-stack.mts';
import { startBusyWorker } from './device-control-worker.mts';
import { buildIosProbe } from '../../services/node/scripts/device-input-probes.mjs';

const env = (name: string) => process.env[`FARMSLOT_DEVICE_PROOF_${name}`];
const settings = {
  udid: env('UDID') ?? '',
  serial: env('SERIAL') ?? '',
  out: env('OUT'),
  worker: env('WORKER') === '1',
};
const ready = settings.udid && /^emulator-\d+$/.test(settings.serial);
const IOS = { slotId: SLOT.a, resourceId: 'ios-sim' };
const ANDROID = { slotId: SLOT.android, resourceId: 'android' };

const refuses = (promise: Promise<unknown>, expected: string) =>
  assert.rejects(promise, (error: unknown) => {
    const seen = error instanceof Error && 'code' in error ? error.code : undefined;
    assert.equal(seen, expected, `expected ${expected}, got ${String(seen)}: ${String(error)}`);
    return true;
  });

async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never saw ${what}`);
}

function person(stack: DeviceStack, client: StackClient) {
  const fleet = async () =>
    (await client.call<DeviceInventoryFleetResult>(DeviceMethods.fleetInventory, {})).devices;
  return {
    client,
    fleet,
    simulator: async () =>
      (await fleet()).find(({ canonicalId }) => canonicalId === settings.udid)!,
    takeOver: (binding: object) =>
      client.call<DeviceControlTakeOverResult>(DeviceMethods.takeOver, {
        ...binding,
        reason: 'live proof',
      }),
    release: (controlId: string) =>
      client.call<{ released: boolean }>(DeviceMethods.release, { controlId }),
    tool: (binding: object, controlId: string | undefined, action: object) =>
      client.call<DeviceToolResult>(DeviceMethods.uiTool, { ...binding, controlId, action }),
    host: (controlId: string, action: object) =>
      client.call<DeviceToolsHostResult>(DeviceMethods.hostTool, { controlId, action }, 240_000),
    input: (
      { controlId, target }: DeviceControlTakeOverResult['session'],
      frame: Pick<StreamFrameV2, 'captureGen' | 'geomGen'>,
      event: DeviceInputEvent,
      change: object = {},
    ) =>
      client.call(DeviceMethods.input, {
        controlId,
        physicalId: target.physicalId,
        ...(target.windowId ? { windowId: target.windowId } : {}),
        handoffEpoch: target.handoffEpoch,
        captureGeneration: frame.captureGen,
        geometryGeneration: frame.geomGen,
        event,
        ...change,
      }),
    run: async (slotId: string) =>
      (await client.call<{ run: Run }>(Methods.RUN_GET, { runId: stack.runs[slotId] })).run,
  };
}

const acquire = (client: StackClient, stack: DeviceStack, slotId: string, queue = false) =>
  client.call<{ ok: boolean }>(
    Methods.RUNTIME_CAPABILITY_ACQUIRE,
    {
      slotId,
      capabilityId: 'sim-app',
      ownerRunId: stack.runs[slotId],
      proofRequirement: { capabilityId: 'sim-app', reason: 'live proof', mode: 'state' },
      ...(queue ? { queueOnConflict: true } : {}),
    },
    240_000,
  );

/** The ending clients act on: by the time it arrives the device can be taken again. */
const ended = ({ client }: { client: StackClient }, endedBy: string) =>
  until(
    () =>
      client.events.some(
        ({ event, payload }) =>
          event === Events.DEVICE_CONTROL_CHANGED &&
          (payload as { endedBy?: string }).endedBy === endedBy,
      ),
    `control ended by ${endedBy}`,
  );

const TAP: DeviceInputEvent = { type: 'touch', phase: 'down', pointerId: 0, u: 0.5, v: 0.5 };
const NO_FRAME = { captureGen: 1, geomGen: 1 };
/** A settled run whose worker has nothing left to do, so the fence has nothing to stop. */
const IDLE_RUN = { status: 'monitoring' } as const;
const monitored = (steps: Run['steps']): Run['steps'] =>
  steps.map((step) => ({
    ...step,
    status:
      step.name === 'monitor'
        ? 'running'
        : step.name === 'review' || step.name === 'complete'
          ? 'pending'
          : 'done',
  }));
/** A worker nobody can observe: idleness can never be proven for it. */
const unprovenWorker = (runId: string, steps: Run['steps']) => ({
  status: 'monitoring' as const,
  steps: monitored(steps),
  agentContexts: [
    {
      id: 'dev',
      role: 'dev' as const,
      label: 'Worker',
      runner: 'claude' as const,
      runId,
      slotId: SLOT.android,
      status: 'working' as const,
      target: { session: 'device-proof-none', target: 'device-proof-none:0.0' },
      updatedAt: new Date().toISOString(),
    },
  ],
});

test(
  'a person takes, uses, loses and gives back real devices',
  { skip: !ready && 'set FARMSLOT_DEVICE_PROOF_*', timeout: 600_000 },
  async (t) => {
    const work = await mkdtemp('/tmp/fs-devproof-');
    t.after(() => rm(work, { recursive: true, force: true }));
    const iosApp: string = await buildIosProbe(work);
    const stack = await startDeviceStack({ ...settings, iosApp });
    t.after(() => stack.stop());
    const open = async (who: 'owner' | 'other') => {
      const grant = await stack.people[who].signIn();
      return { ...person(stack, await connect(stack.url, grant.accessToken)), session: grant };
    };
    for (const slotId of [SLOT.a, SLOT.b]) stack.updateRun(stack.runs[slotId]!, IDLE_RUN);
    const report: Record<string, unknown> = {};
    const step = async (name: string, work: () => Promise<unknown>) => {
      const from = performance.now();
      const detail = await work();
      report[name] = { ms: Math.round(performance.now() - from), ...(detail ? { detail } : {}) };
      console.log(`ok ${name}`, JSON.stringify(report[name]));
    };
    const owner = await open('owner');
    const other = await open('other');

    await step('one entry per device; no control without a window', async () => {
      const simulators = (await owner.fleet()).filter((d) => d.canonicalId === settings.udid);
      assert.deepEqual(
        simulators.map(({ shared, slots }) => [shared?.dedicated, slots.map((s) => s.slotId)]),
        [[true, [SLOT.a, SLOT.b]]],
      );
      await refuses(owner.takeOver(IOS), 'CONTROL_WINDOW_REQUIRED');
    });

    await step(
      'a lease opens the window; the next borrower queues; strangers see no name',
      async () => {
        assert.equal((await acquire(owner.client, stack, SLOT.a)).ok, true);
        assert.equal((await acquire(owner.client, stack, SLOT.b, true)).ok, false);
        const { lease } = await owner.simulator();
        assert.deepEqual([lease?.state, lease?.waiters], ['ready', 1]);
        assert.equal(lease?.holder.redacted, undefined);
        const foreign = await other.simulator();
        assert.deepEqual(foreign.lease?.holder, { redacted: true, label: 'another principal' });
        assert.doesNotMatch(
          JSON.stringify(foreign.lease),
          new RegExp(`${stack.runs[SLOT.a]}|${stack.people.owner.principal.id}`),
        );
      },
    );

    let held = await owner.takeOver(IOS);
    await step('take-over fences the slot and stops its run', async () => {
      assert.equal(held.quiescedRunId, stack.runs[SLOT.a]);
      assert.match(held.session.target.authority.principalGeneration, /^(0|[1-9]\d*)$/);
      const run = await owner.run(SLOT.a);
      assert.equal(run.status, 'paused');
      assert.equal(run.humanInterventions?.length, 1);
      assert.equal(run.humanInterventions?.[0]?.endedAt, undefined);
      await refuses(other.takeOver(IOS), 'DEVICE_FENCED_FOR_HUMAN');
      const boot = await owner.client.call(Methods.RESOURCE_CONTROL, { ...IOS, action: 'boot' });
      assert.match(JSON.stringify(boot), /"ok":false.*DEVICE_FENCED_FOR_HUMAN/);
      await refuses(acquire(owner.client, stack, SLOT.a), 'DEVICE_FENCED_FOR_HUMAN');
      return { session: held.session.inputCapability, detail: held.session.inputDetail };
    });

    await step('input is refused unless every binding matches', async () => {
      const { session } = held;
      const epoch = { handoffEpoch: session.target.handoffEpoch + 1 };
      await refuses(owner.input(session, NO_FRAME, TAP, epoch), 'STALE_CONTROL_EPOCH');
      await refuses(
        owner.input(session, NO_FRAME, TAP, { windowId: undefined }),
        'STALE_CONTROL_EPOCH',
      );
      await refuses(other.input(session, NO_FRAME, TAP), 'CONTROL_NOT_HELD');
      await refuses(owner.input(session, NO_FRAME, TAP), 'GEOMETRY_UNTRUSTED');
      await refuses(other.tool(IOS, session.controlId, { tool: 'shake' }), 'CONTROL_NOT_HELD');
    });

    await step(
      'the simulator streams, and a tap needs a picture matched to its screen',
      async () => {
        const { client } = owner;
        const from = client.frames.length;
        await client.call(Methods.STREAM_SUBSCRIBE, { ...IOS, protocolVersion: 2, tier: 'focus' });
        const bytes = await until(() => client.frames[from], 'a simulator frame');
        const frame = decodeStreamFrameV2(bytes)!;
        const tap = owner.input(held.session, frame, TAP);
        // Only a node with Accessibility can match the window to the screen inside it.
        if (frame.geometryTrusted) {
          await tap;
          await owner.input(held.session, frame, { ...TAP, phase: 'up' });
        } else await refuses(tap, 'GEOMETRY_UNTRUSTED');
        await client.call(Methods.STREAM_UNSUBSCRIBE, IOS);
        return { trusted: frame.geometryTrusted, width: frame.width, height: frame.height };
      },
    );

    await step('tools run on the held simulator', async () => {
      const { controlId } = held.session;
      for (const action of [
        { tool: 'dark-mode', enabled: true },
        { tool: 'dark-mode', enabled: false },
        { tool: 'shake' },
        { tool: 'mock-location', lat: 48.85, lon: 2.35 },
        { tool: 'rotate', orientation: 'landscape-left' },
        { tool: 'rotate', orientation: 'portrait' },
      ])
        assert.equal((await owner.tool(IOS, controlId, action)).ok, true, JSON.stringify(action));
      const link = await owner.tool(IOS, controlId, {
        tool: 'deep-link',
        url: 'https://example.com/secret-path?token=secret-token',
      });
      assert.doesNotMatch(JSON.stringify(link), /secret/);
      const shot = await other.tool(IOS, undefined, { tool: 'screenshot' });
      assert.ok(shot.image && shot.image.height > shot.image.width);
    });

    await step(
      'a shared install needs a pin, then runs inside a fresh isolation cycle',
      async () => {
        const { controlId, target } = held.session;
        const install = { tool: 'install-build', path: iosApp };
        await refuses(owner.host(controlId, install), 'SEALED_ARTIFACT_REQUIRED');
        await refuses(
          owner.host(controlId, { ...install, sha256: 'a'.repeat(64) }),
          'SEALED_ARTIFACT_REQUIRED',
        );
        // A refused pin costs nothing: the window and the session are the same.
        assert.equal((await owner.simulator()).lease?.state, 'ready');
        const { getNode } = await import('../../services/gateway/src/fleet/machine-registry.js');
        const { runNodeTool } =
          await import('../../services/gateway/src/device-control/node-control.js');
        const { sha256 } = await runNodeTool(
          getNode(target.machine)!,
          { platform: target.platform, identity: target.deviceIdentity },
          { tool: 'digest-build', path: iosApp },
        );
        const result = await owner.host(controlId, { ...install, sha256 });
        assert.equal(result.ok, true);
        assert.ok(result.session!.target.handoffEpoch > target.handoffEpoch);
        await refuses(owner.input(held.session, NO_FRAME, TAP), 'STALE_CONTROL_EPOCH');
        held = { ...held, session: result.session! };
        await refuses(owner.input(held.session, NO_FRAME, TAP), 'GEOMETRY_UNTRUSTED');
        return { epochs: [target.handoffEpoch, held.session.target.handoffEpoch] };
      },
    );

    await step('giving it back keeps the place in line and ends the session for good', async () => {
      const { controlId, target } = held.session;
      assert.equal((await owner.release(controlId)).released, true);
      assert.equal((await owner.release(controlId)).released, false);
      await refuses(owner.input(held.session, NO_FRAME, TAP), 'CONTROL_NOT_HELD');
      const { lease, control } = await owner.simulator();
      assert.deepEqual([lease?.state, lease?.waiters, control], ['ready', 1, undefined]);
      const run = await owner.run(SLOT.a);
      assert.equal(run.status, 'paused');
      assert.ok(run.humanInterventions?.[0]?.endedAt);
      held = await owner.takeOver(IOS);
      assert.ok(held.session.target.handoffEpoch > target.handoffEpoch);
    });

    await step('revoked access ends control; a new sign-in does not bring it back', async () => {
      const admin = await open('owner');
      await admin.client.call(Methods.AUTH_SESSION_REVOKE, { sessionId: owner.session.session.id });
      await ended(admin, 'revoked');
      await refuses(admin.input(held.session, NO_FRAME, TAP), 'CONTROL_NOT_HELD');
      held = await admin.takeOver(IOS);
      Object.assign(owner, admin);
    });

    await step('a dropped connection ends control', async () => {
      await owner.client.close();
      await ended(other, 'disconnect');
      Object.assign(owner, await open('owner'));
      await refuses(owner.input(held.session, NO_FRAME, TAP), 'CONTROL_NOT_HELD');
    });

    await step('a lost node ends control', async () => {
      held = await owner.takeOver(IOS);
      await stack.restartNode('SIGKILL');
      await ended(owner, 'node-lost');
      await refuses(owner.input(held.session, NO_FRAME, TAP), 'CONTROL_NOT_HELD');
    });

    await step(
      'a build that does not install quarantines; an admin returns it to service',
      async () => {
        held = await owner.takeOver(IOS);
        const broken = path.join(stack.root, 'Broken.app');
        await mkdir(broken);
        await writeFile(path.join(broken, 'Info.plist'), 'not a plist');
        const { controlId, target } = held.session;
        const { getNode } = await import('../../services/gateway/src/fleet/machine-registry.js');
        const { runNodeTool } =
          await import('../../services/gateway/src/device-control/node-control.js');
        const device = { platform: target.platform, identity: target.deviceIdentity };
        const { sha256 } = await runNodeTool(getNode(target.machine)!, device, {
          tool: 'digest-build',
          path: broken,
        });
        await refuses(
          owner.host(controlId, { tool: 'install-build', path: broken, sha256 }),
          'DEVICE_QUARANTINED',
        );
        const { lease, control, shared } = await owner.simulator();
        assert.deepEqual([lease?.state, control], ['quarantined', undefined]);
        assert.match(lease?.quarantineReason ?? '', /install-build/);
        await refuses(owner.takeOver(IOS), 'DEVICE_QUARANTINED');
        const retry = () =>
          owner.client.call<RuntimeCapabilityRetryCleanResult>(
            DeviceMethods.retryClean,
            { slotId: SLOT.b, physicalId: shared!.physicalId },
            240_000,
          );
        assert.deepEqual(await retry(), { outcome: 'clean' });
        // The first slot lost its lease with its window: the one that waited is next, not it.
        assert.equal((await acquire(owner.client, stack, SLOT.a)).ok, false);
        assert.equal((await acquire(owner.client, stack, SLOT.b)).ok, true);
        assert.equal((await owner.simulator()).lease?.state, 'ready');
        await refuses(retry(), 'NOT_QUARANTINED');
        return { reason: lease?.quarantineReason };
      },
    );

    await step('a worker that cannot be proven idle refuses the person', async () => {
      const runId = stack.runs[SLOT.android]!;
      const { steps } = await owner.run(SLOT.android);
      stack.updateRun(runId, unprovenWorker(runId, steps));
      const from = performance.now();
      // Nor can such a worker be resumed, and the person is told the run still waits for that.
      const refusal = await owner.takeOver(ANDROID).then(String, (error: unknown) => String(error));
      assert.match(refusal, /TAKEOVER_QUIESCE_FAILED: .* stays paused: /);
      const waitedMs = Math.round(performance.now() - from);
      assert.ok(waitedMs >= 4_000 && waitedMs < 8_000, `waited ${waitedMs} ms`);
      const run = await owner.run(SLOT.android);
      assert.equal(run.humanInterventions, undefined);
      assert.ok(!(await owner.fleet()).some((device) => device.control));
      stack.updateRun(runId, { ...IDLE_RUN, steps, agentContexts: [] });
      return { waitedMs, status: run.status };
    });

    await step('touch reaches the emulator through the stream it is shown on', async () => {
      const { client } = owner;
      const { session } = await owner.takeOver(ANDROID);
      assert.equal(session.inputCapability, 'ready', session.inputDetail);
      await client.call(Methods.STREAM_SUBSCRIBE, {
        ...ANDROID,
        protocolVersion: 2,
        tier: 'focus',
      });
      const last = () => {
        const frame = client.frames.at(-1);
        return frame && decodeStreamFrameV2(frame);
      };
      const first = await until(last, 'a frame');
      const tap = async (u: number, v: number) => {
        for (const phase of ['down', 'up'] as const)
          await owner.input(session, last()!, { type: 'touch', phase, pointerId: 0, u, v });
      };
      await tap(0.5, 0.5);
      const stale = { captureGen: first.captureGen + 1, geomGen: first.geomGen };
      await refuses(owner.input(session, stale, TAP), 'STALE_DEVICE_GENERATION');
      await owner.release(session.controlId);
      return { width: first.width, height: first.height };
    });

    if (settings.worker)
      await step('a busy agent is interrupted and idle before the person is let in', async () => {
        const { steps } = await owner.run(SLOT.android);
        const worker = await startBusyWorker(stack, SLOT.android, monitored(steps));
        try {
          const from = performance.now();
          const { session, quiescedRunId } = await owner.takeOver(ANDROID);
          const grantedMs = Math.round(performance.now() - from);
          assert.equal(quiescedRunId, stack.runs[SLOT.android]);
          assert.equal(await worker.progress(), 'idle');
          assert.equal(worker.sleeping(), false, 'its command is gone too');
          assert.equal((await owner.run(SLOT.android)).status, 'paused');
          await owner.release(session.controlId);
          return { grantedMs };
        } finally {
          await worker.stop();
        }
      });

    if (settings.out) {
      await mkdir(settings.out, { recursive: true });
      await writeFile(
        path.join(settings.out, 'device-control-rpc.json'),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
  },
);
