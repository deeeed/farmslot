import { randomUUID } from 'node:crypto';

import type { RuntimeCapabilityWindow, SlotSharedDevice } from '@farmslot/protocol';
import type { SlotVars } from '@farmslot/slot-config';

/**
 * ADR-080 B3.4: a slot action or resource hook may drive a `$shared` device
 * only for the window that holds it.
 *
 * Whether a command touches the device is decided by a SENTINEL DRY-RUN, not
 * by reading the template: every identity value of the shared device is
 * replaced by a unique sentinel and the command is rendered through the very
 * expansion the real dispatch uses (template, then `command_env` and its
 * domains). A sentinel in the output means some path - `{{udid}}`, an env
 * domain value such as `TARGET='{{simulator}}'`, a hard-coded identity -
 * reaches the device. Rendering that throws is treated as touching it.
 */

export type SharedActionVerdict =
  | { touches: false }
  | { touches: true; device: SlotSharedDevice; refusal?: string };

export interface SharedActionInput {
  slotId: string;
  slotVars: SlotVars;
  mode: 'execute' | 'copy';
  /** The exact expansion the dispatch would run, for the given slot vars. */
  render: (vars: SlotVars) => string;
  /** Set only in-process by the capability layer dispatching its own lease step. */
  capabilityDispatch?: boolean;
  /** The current `ready` window this slot holds on the device, if any. */
  readyWindow: (device: SlotSharedDevice) => Promise<RuntimeCapabilityWindow | undefined>;
  currentSlotEpoch: (slotId: string) => Promise<number>;
}

function withSentinel(vars: SlotVars, device: SlotSharedDevice, sentinel: string): SlotVars {
  const identity = new Set(Object.values(device.identity));
  return {
    ...vars,
    resourceVars: Object.fromEntries(
      Object.entries(vars.resourceVars).map(([field, value]) => [
        field,
        identity.has(value) ? sentinel : value,
      ]),
    ),
  };
}

function touchesDevice(input: SharedActionInput, device: SlotSharedDevice): boolean {
  const sentinel = `farmslot-shared-${randomUUID()}`;
  let rendered: string;
  try {
    rendered = input.render(withSentinel(input.slotVars, device, sentinel));
  } catch {
    // An expansion that cannot be rendered cannot be proven device-free.
    return true;
  }
  return (
    rendered.includes(sentinel) ||
    Object.values(device.identity).some((value) => value && rendered.includes(value))
  );
}

export async function checkSharedDeviceAction(
  input: SharedActionInput,
): Promise<SharedActionVerdict> {
  const device = input.slotVars.sharedDevices?.[0];
  if (!device || !touchesDevice(input, device)) return { touches: false };
  if (input.mode === 'copy') {
    // A returned command would run outside every fence: never handed out.
    return {
      touches: true,
      device,
      refusal: `shared-action-copy-refused: ${device.sharedId} is a shared device; copy is refused`,
    };
  }
  if (input.capabilityDispatch) return { touches: true, device };
  const window = await input.readyWindow(device);
  if (!window) {
    return {
      touches: true,
      device,
      refusal: `shared-resource-held-elsewhere: slot ${input.slotId} holds no ready window on ${device.sharedId}`,
    };
  }
  if (window.slotEpoch !== (await input.currentSlotEpoch(input.slotId))) {
    return {
      touches: true,
      device,
      refusal: `stale-epoch: window ${window.id} was opened for an earlier slot epoch`,
    };
  }
  return { touches: true, device };
}
