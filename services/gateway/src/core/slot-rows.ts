import { type FarmStatusSlotRow, slotRowRunIds } from './slot-status-row.js';

export interface SlotRows {
  bySlot: Map<string, Readonly<FarmStatusSlotRow>>;
  /** Every run any row names, including a duplicate or unnamed row `bySlot` leaves out. */
  runIds: ReadonlySet<string>;
}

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
    const bySlot: SlotRows['bySlot'] = new Map();
    const runIds = new Set<string>();
    for (const row of slots) {
      if (!isStatusRecord(row)) throw new TypeError(`${file} has a slot row that is not an object`);
      if (typeof row.slot === 'string' && !bySlot.has(row.slot)) bySlot.set(row.slot, row);
      for (const id of slotRowRunIds(row)) runIds.add(id);
    }
    keyed = { bySlot, runIds };
    slotRowsBySnapshot.set(slots, keyed);
  }
  return keyed;
}

function isStatusRecord(
  value: unknown,
): value is Readonly<FarmStatusSlotRow & Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
