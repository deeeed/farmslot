import type { FarmStatusSlotRow } from './slot-status-row.js';

export type SlotRows = Map<string, Readonly<FarmStatusSlotRow>>;

/** Share the keyed rows for one immutable status snapshot across its readers. */
const slotRowsBySnapshot = new WeakMap<readonly unknown[], SlotRows>();

/** The rows of one status document by slot id; `file` names it in errors. */
export function keyedSlotRows(data: unknown, file: string): SlotRows {
  // A corrupt status file throws, as JSON.parse's untyped reads did: ownership checks must not
  // mistake it for an absent row.
  if (!isStatusRecord(data)) throw new TypeError(`${file} is not a status object`);
  const slots = data.slots ?? [];
  if (!Array.isArray(slots)) throw new TypeError(`${file} slots is not a list`);
  let keyed = slotRowsBySnapshot.get(slots);
  if (!keyed) {
    keyed = new Map();
    for (const row of slots) {
      if (!isStatusRecord(row)) throw new TypeError(`${file} has a slot row that is not an object`);
      if (typeof row.slot === 'string' && !keyed.has(row.slot)) keyed.set(row.slot, row);
    }
    slotRowsBySnapshot.set(slots, keyed);
  }
  return keyed;
}

function isStatusRecord(
  value: unknown,
): value is Readonly<FarmStatusSlotRow & Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
