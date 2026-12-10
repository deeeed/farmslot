import { useMemo, useRef } from 'react';

import type { PendingDecision, SlotStatus } from '@farmslot/protocol';

import { filterDecisionsByQuery } from '../../lib/list-search-filter';
import { filterDecisions, type GlobalFilters, type SlotFilterContext } from '../../store/filters';

/**
 * Narrow primitive-valued selector for Inbox's fleet lookup: encodes only `(project, machine)`
 * per slot so routine slot heartbeats never produce a shallowly different object under `useShallow`.
 */
export function selectInboxSlotFilterSignatures(
  slots: readonly SlotStatus[] | undefined,
): Record<string, string> {
  const signatures: Record<string, string> = {};
  if (!slots?.length) return signatures;
  for (const slot of slots) {
    signatures[slot.slot] = `${slot.project}\0${slot.machine}`;
  }
  return signatures;
}

export function buildSlotFilterContextMap(
  signatures: Readonly<Record<string, string>>,
): Map<string, SlotFilterContext> {
  const map = new Map<string, SlotFilterContext>();
  for (const [slotId, encoded] of Object.entries(signatures)) {
    const sep = encoded.indexOf('\0');
    const project = sep >= 0 ? encoded.slice(0, sep) : encoded;
    const machine = sep >= 0 ? encoded.slice(sep + 1) : '';
    map.set(slotId, { project, machine });
  }
  return map;
}

export interface UseInboxListDataInput {
  focused: boolean;
  authorityEpoch: number;
  decisions: PendingDecision[];
  filters: GlobalFilters;
  slotFilterSignatures: Readonly<Record<string, string>>;
  deferredSearchQuery: string;
}

/**
 * Derives scoped and search-filtered Inbox decisions while latching inputs when blurred
 * so background updates skip rebuilding Inbox while on another tab. Resets on `authorityEpoch`.
 */
export function useInboxListData({
  focused,
  authorityEpoch,
  decisions,
  filters,
  slotFilterSignatures,
  deferredSearchQuery,
}: UseInboxListDataInput) {
  const focusedInputsRef = useRef({
    epoch: authorityEpoch,
    decisions,
    filters,
    slotFilterSignatures,
    deferredSearchQuery,
  });
  if (focused || focusedInputsRef.current.epoch !== authorityEpoch) {
    focusedInputsRef.current = {
      epoch: authorityEpoch,
      decisions,
      filters,
      slotFilterSignatures,
      deferredSearchQuery,
    };
  }
  const {
    decisions: listDecisions,
    filters: listFilters,
    slotFilterSignatures: listSlotSignatures,
    deferredSearchQuery: listSearchQuery,
  } = focusedInputsRef.current;

  const slotById = useMemo(
    () => buildSlotFilterContextMap(listSlotSignatures),
    [listSlotSignatures],
  );

  const scopedDecisions = useMemo(
    () => filterDecisions(listDecisions, listFilters, slotById),
    [listDecisions, listFilters, slotById],
  );

  const filteredDecisions = useMemo(
    () => filterDecisionsByQuery(scopedDecisions, listSearchQuery),
    [scopedDecisions, listSearchQuery],
  );

  return { scopedDecisions, filteredDecisions };
}
