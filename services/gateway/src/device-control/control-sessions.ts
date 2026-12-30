import {
  type CanonicalDeviceTarget,
  type DeviceControlChangedPayload,
  DeviceControlRefusal,
  type DeviceControlSession,
  directDeviceMachine,
  Events,
  type Principal,
} from '@farmslot/protocol';

import { readDirectDeviceOwners } from '../fleet/device-fleet-inventory.js';
import type { ConnectedNode } from '../fleet/machine-registry.js';
import { resourceRevisions } from '../resources/revisions.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import { currentSlotEpoch } from '../runtime-capabilities/shared-devices/gateway-guard.js';

import { liftDeviceFence } from './fence.js';
import { endIntervention } from './human-interventions.js';
import { stopNodeControl } from './node-control.js';
import type { Broadcast } from './quiesce.js';
import type { SlotDevice } from './slot-devices.js';
import { bindSharedWindow, type ResolvedDeviceTarget, type TargetCaller } from './target.js';

/** The connection that asks. Nothing here is ever sent to a client or stored. */
export interface ControlCaller extends TargetCaller {
  clientId: string;
  credentialId?: string;
  /** Re-reads the live credential store: false once the same authority is gone or changed. */
  stillAuthorized(): boolean;
  connected(): boolean;
  broadcast: Broadcast;
}

export interface HeldControl {
  session: DeviceControlSession;
  caller: ControlCaller;
  device: ResolvedDeviceTarget['device'];
  node: ConnectedNode;
  /** Its worker was stopped, and its proofs are now human-tainted. */
  runId?: string;
  interventionId?: string;
  /** The window is being cleaned and reinstalled: no input, and its states are expected. */
  reinstalling?: boolean;
}

type EndedBy = DeviceControlChangedPayload['endedBy'];

/**
 * ADR-081 §4.4: live control sessions. Each belongs to one connection, one principal generation
 * and one device epoch, and exists only in memory, so nothing can bring an ended one back: not a
 * reconnect, a re-issued credential or a gateway restart.
 */
const held = new Map<string, HeldControl>();

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function controlOfDevice(physicalId: string): HeldControl | undefined {
  return [...held.values()].find((control) => control.session.target.physicalId === physicalId);
}

export function announce(
  broadcast: Broadcast,
  target: CanonicalDeviceTarget,
  change: Pick<DeviceControlChangedPayload, 'held' | 'endedBy'>,
): void {
  const { physicalId, slotId, resourceId } = target;
  broadcast(Events.DEVICE_CONTROL_CHANGED, {
    physicalId,
    slotId,
    resourceId,
    ...change,
  } satisfies DeviceControlChangedPayload);
  resourceRevisions.advance({ family: 'capabilities' });
}

export function holdControl(control: HeldControl): void {
  watchTargets();
  held.set(control.session.controlId, control);
  announce(control.caller.broadcast, control.session.target, { held: true });
}

/** Each step runs even when one before it failed: a device must not stay fenced by a dead node. */
async function settle(steps: ReadonlyArray<[what: string, step: () => Promise<void>]>) {
  for (const [what, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.warn(`[device-control] ${what} failed: ${errorText(error)}`);
    }
  }
}

/**
 * Ends a session. Removing it first is what stops input; the fence lifts last, once fingers are
 * up, the window has its new epoch and the run knows when the person left.
 */
export async function endControl(control: HeldControl, endedBy?: EndedBy): Promise<boolean> {
  const { controlId, target } = control.session;
  if (!held.delete(controlId)) return false;
  const { runId, interventionId } = control;
  await settle([
    ['stopping input on the node', () => stopNodeControl(control.node, controlId)],
    [
      'closing the window override',
      async () => {
        if (target.windowId) {
          await getRuntimeCapabilityRegistry().endControlOverride(target.windowId, controlId);
        }
      },
    ],
    [
      'recording the end of the intervention',
      async () => {
        if (runId && interventionId) {
          await endIntervention(runId, interventionId, new Date().toISOString());
        }
      },
    ],
  ]);
  liftDeviceFence(controlId);
  announce(control.caller.broadcast, target, { held: false, ...(endedBy ? { endedBy } : {}) });
  return true;
}

function endSoon(control: HeldControl, endedBy: EndedBy): void {
  endControl(control, endedBy).catch((error: unknown) => {
    console.error(`[device-control] ending control failed: ${errorText(error)}`);
  });
}

/** The caller's own session, or a refusal that does not say whether the id exists. */
export function requireControl(
  controlId: string,
  clientId: string,
  principal: Principal,
): HeldControl {
  const control = held.get(controlId);
  if (
    !control ||
    control.caller.clientId !== clientId ||
    control.caller.principal.id !== principal.id ||
    (control.caller.principal.generation ?? 0) !== (principal.generation ?? 0)
  ) {
    throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'take control of the device first.');
  }
  if (!control.caller.stillAuthorized()) {
    endSoon(control, 'revoked');
    throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'your access changed; take control again.');
  }
  return control;
}

/** A slot that now configures the device ends direct control: its runs have to be fenced. */
async function directStaleReason({ device }: HeldControl): Promise<string | null> {
  try {
    const { slotIds } = await readDirectDeviceOwners(device, false);
    return slotIds.length ? `the device now belongs to ${slotIds.join(', ')}.` : null;
  } catch (error) {
    // An unreadable list names no new owner; a device that is gone refuses the input itself.
    if (error instanceof DeviceControlRefusal && error.code === 'INPUT_UNAVAILABLE') return null;
    throw error;
  }
}

async function staleReason(control: HeldControl, withSlotEpoch: boolean): Promise<string | null> {
  const { target } = control.session;
  if (directDeviceMachine(target.slotId) !== undefined) {
    return withSlotEpoch ? directStaleReason(control) : null;
  }
  if (withSlotEpoch && (await currentSlotEpoch(target.slotId)) !== target.slotEpoch) {
    return `${target.slotId} was given to another run.`;
  }
  if (!target.shared) return null;
  const device: SlotDevice = control.device;
  const snapshot = await getRuntimeCapabilityRegistry().snapshot();
  try {
    const window = bindSharedWindow(snapshot, device, target.slotEpoch, control.caller);
    return window.id === target.windowId &&
      window.handoffEpoch === target.handoffEpoch &&
      window.controlOverride?.controlId === control.session.controlId
      ? null
      : 'the device window changed.';
  } catch (error) {
    if (error instanceof DeviceControlRefusal) return error.message;
    throw error;
  }
}

/**
 * Re-checked before every input and tool. `withSlotEpoch` reads the slot row, so pointer moves
 * leave it to the slot-change watcher and use only the committed window, which is in memory.
 */
export async function assertStillBound(control: HeldControl, withSlotEpoch = true): Promise<void> {
  if (control.reinstalling) {
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', 'a build is being installed.');
  }
  const stale = await staleReason(control, withSlotEpoch);
  if (!stale) return;
  endSoon(control, 'stale-target');
  throw new DeviceControlRefusal('STALE_CONTROL_EPOCH', stale);
}

/** One socket closed: a client's own sessions, or those on a node that went away. */
export function endControlOfSocket(clientId: string, ws: unknown): void {
  for (const control of held.values()) {
    if (control.caller.clientId === clientId) endSoon(control, 'disconnect');
    else if (control.node.ws === ws) endSoon(control, 'node-lost');
  }
}

/** A credential, role or identity changed: sessions end now, not when their sockets close. */
export function endRevokedControl(): void {
  for (const control of held.values()) {
    if (!control.caller.stillAuthorized()) endSoon(control, 'revoked');
  }
}

async function endStaleControl(): Promise<void> {
  for (const control of [...held.values()]) {
    if (control.reinstalling || !(await staleReason(control, true))) continue;
    await endControl(control, 'stale-target');
  }
}

let watching = false;

/** A window that closes or a slot that changes owner ends control without waiting for a tap. */
function watchTargets(): void {
  if (watching) return;
  watching = true;
  resourceRevisions.subscribe(({ changes }) => {
    if (held.size === 0) return;
    if (!changes.some(({ key }) => key.family === 'capabilities' || key.family === 'slots')) return;
    endStaleControl().catch((error: unknown) => {
      console.error(`[device-control] target check failed: ${errorText(error)}`);
    });
  });
}
