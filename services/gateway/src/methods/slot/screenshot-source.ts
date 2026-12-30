// Where a live screenshot comes from: a slot's indexed pool entry, or a device no slot owns.
import { directSlotDevice } from '../../device-control/slot-devices.js';
import { assertDirectDevice } from '../../fleet/device-fleet-inventory.js';
import type { MachinePoolSnapshot } from '../../fleet/machine-pool-snapshot.js';

const trimNonEmpty = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export interface IndexedSlotScreenshotSource {
  slotId: string;
  machine: string;
  platform: string;
  projectName: string;
  repo: string;
  resources: Record<string, Record<string, unknown>>;
}

function lookupIndexedSlot(
  snapshot: Pick<MachinePoolSnapshot, 'poolBySlot'>,
  slotId: string,
): IndexedSlotScreenshotSource | null {
  const entries = snapshot.poolBySlot.get(slotId);
  const pool = entries?.[0]?.pool;
  if (!pool) return null;
  const poolSlot = pool.slots?.find((slot) => slot.id === slotId);
  if (!poolSlot) return null;
  const resources =
    poolSlot.resources && typeof poolSlot.resources === 'object'
      ? (poolSlot.resources as Record<string, Record<string, unknown>>)
      : {};
  return {
    slotId,
    machine: trimNonEmpty(pool.machine),
    platform: trimNonEmpty(poolSlot.platform ?? pool.platform),
    projectName: trimNonEmpty(poolSlot.project ?? pool.project),
    repo: trimNonEmpty(poolSlot.repo),
    resources,
  };
}

/** A device no slot owns, in the shape of a slot that has only it. */
async function directCaptureSource(
  slotId: string,
  resourceId: string | undefined,
): Promise<IndexedSlotScreenshotSource | null> {
  const direct = directSlotDevice({ slotId, resourceId });
  if (!direct) return null;
  await assertDirectDevice(direct);
  const { value } = direct.identity;
  return {
    slotId,
    machine: direct.machine,
    platform: direct.platform,
    projectName: '',
    repo: '',
    resources: {
      [direct.resourceId]: direct.platform === 'ios' ? { simulator: value } : { adb_serial: value },
    },
  };
}

export const screenshotSource = async (
  snapshot: Pick<MachinePoolSnapshot, 'poolBySlot'>,
  slotId: string,
  resourceId: string | undefined,
): Promise<IndexedSlotScreenshotSource | null> =>
  (await directCaptureSource(slotId, resourceId)) ?? lookupIndexedSlot(snapshot, slotId);
