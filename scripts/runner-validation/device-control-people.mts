// What device-control-proof.mts asks of its stack: people, the RPCs they send, and fixtures.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  type DeviceControlTakeOverResult,
  type DeviceInputEvent,
  type DeviceInventoryFleetResult,
  DeviceMethods,
  type DeviceToolResult,
  type DeviceToolsHostResult,
  Events,
  Methods,
  type Run,
  type StreamFrameV2,
} from '@farmslot/protocol';

import { type DeviceStack, SLOT, type StackClient } from './device-control-stack.mts';

export const refuses = (promise: Promise<unknown>, expected: string) =>
  assert.rejects(promise, (error: unknown) => {
    const seen = error instanceof Error && 'code' in error ? error.code : undefined;
    assert.equal(seen, expected, `expected ${expected}, got ${String(seen)}: ${String(error)}`);
    return true;
  });

export async function until<T>(read: () => Promise<T | undefined> | T | undefined, what: string) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never saw ${what}`);
}

/** The build as the device's own node hashes it, which is what a pin has to name. */
export async function digestOf({ target }: DeviceControlTakeOverResult['session'], build: string) {
  const { getNode } = await import('../../services/gateway/src/fleet/machine-registry.js');
  const { runNodeTool } = await import('../../services/gateway/src/device-control/node-control.js');
  const device = { platform: target.platform, identity: target.deviceIdentity };
  const tool = { tool: 'digest-build', path: build } as const;
  return (await runNodeTool(getNode(target.machine)!, device, tool)).sha256;
}

/** A command an agent started with `&`: its shell is gone and it works on in the checkout. */
export async function leaveBehind(stack: DeviceStack, slotId: string, seconds: number) {
  const { stdout } = await promisify(execFile)(
    '/bin/sh',
    ['-c', `sleep ${seconds} >/dev/null 2>&1 & echo $!`],
    { cwd: path.join(stack.root, 'repos', slotId) },
  );
  return Number(stdout);
}

export function person(stack: DeviceStack, client: StackClient, udid: string) {
  const fleet = async () =>
    (await client.call<DeviceInventoryFleetResult>(DeviceMethods.fleetInventory, {})).devices;
  return {
    client,
    fleet,
    simulator: async () => (await fleet()).find(({ canonicalId }) => canonicalId === udid)!,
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

export const acquire = (client: StackClient, stack: DeviceStack, slotId: string, queue = false) =>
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
export const ended = ({ client }: { client: StackClient }, endedBy: string) =>
  until(
    () =>
      client.events.some(
        ({ event, payload }) =>
          event === Events.DEVICE_CONTROL_CHANGED &&
          (payload as { endedBy?: string }).endedBy === endedBy,
      ),
    `control ended by ${endedBy}`,
  );

export const TAP: DeviceInputEvent = { type: 'touch', phase: 'down', pointerId: 0, u: 0.5, v: 0.5 };
export const NO_FRAME = { captureGen: 1, geomGen: 1 };
/** A settled run whose worker has nothing left to do, so the fence has nothing to stop. */
export const IDLE_RUN = { status: 'monitoring' } as const;
export const monitored = (steps: Run['steps']): Run['steps'] =>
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
export const unprovenWorker = (runId: string, steps: Run['steps']) => ({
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
