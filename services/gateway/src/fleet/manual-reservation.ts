import { SLOT_LIFECYCLE, type SlotManualReservation } from '@farmslot/protocol';

/** Parse and validate a persisted `manual_reservation` payload from `.farm-status.json`. */
export function normalizeManualReservation(raw: unknown): SlotManualReservation | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  const executionNodeId =
    typeof record.executionNodeId === 'string' ? record.executionNodeId.trim() : '';
  const claimedAt = typeof record.claimedAt === 'string' ? record.claimedAt.trim() : '';
  if (!sessionId || !executionNodeId || !claimedAt) return null;
  const principalId =
    typeof record.principalId === 'string' && record.principalId.trim()
      ? record.principalId.trim()
      : undefined;
  const note =
    typeof record.note === 'string' && record.note.trim() ? record.note.trim() : undefined;
  return {
    sessionId,
    executionNodeId,
    claimedAt,
    ...(principalId ? { principalId } : {}),
    ...(note ? { note } : {}),
  };
}

/** Extract an active manual reservation from a raw status-file slot row or `SlotStatus`. */
export function manualReservationFromRow(
  row:
    | { readonly manual_reservation?: unknown; readonly manualReservation?: unknown }
    | null
    | undefined,
): SlotManualReservation | null {
  if (!row) return null;
  return normalizeManualReservation(row.manual_reservation ?? row.manualReservation);
}

/** True when a slot row or `SlotStatus` carries an active manual reservation. */
export function isManualReservationActive(
  row:
    | { readonly manual_reservation?: unknown; readonly manualReservation?: unknown }
    | null
    | undefined,
): boolean {
  return manualReservationFromRow(row) !== null;
}

/** Spread helper for `transformSlot` so no extra branch is added to ratcheted functions. */
export function manualReservationTransformField(
  raw: unknown,
): { manualReservation: SlotManualReservation } | Record<string, never> {
  const normalized = normalizeManualReservation(raw);
  return normalized ? { manualReservation: normalized } : {};
}

/**
 * Spread helper for `fleet.refresh` row rebuilds: preserves an active manual reservation
 * and keeps the slot `held` unless the pool explicitly disabled the slot or a release
 * teardown fence (`phase === 'releasing'`) is actively in flight.
 */
export function manualReservationRefreshFields(
  prev: {
    readonly manual_reservation?: unknown;
    readonly manualReservation?: unknown;
    readonly phase?: unknown;
  },
  mode: string | undefined,
): Record<string, unknown> {
  if (mode === 'disabled') return {};
  const normalized = manualReservationFromRow(prev);
  if (!normalized) return {};
  if (prev.phase === 'releasing') {
    return { manual_reservation: normalized };
  }
  return {
    lifecycle: SLOT_LIFECYCLE.held,
    phase: null,
    manual_reservation: normalized,
  };
}
