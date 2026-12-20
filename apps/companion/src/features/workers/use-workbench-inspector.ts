import { useCallback, useEffect, useMemo } from 'react';

import {
  isWorkbenchRowKey,
  Methods,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_KIND_FIELD,
  WORKBENCH_PANE_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchGetResult,
  type WorkbenchRowKey,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useViewChoice, useViewUpdate } from '../../components/view-state';

import { useHeldRead } from './use-held-read';
import { useProbedAccess } from './use-probed-access';
import type { WorkbenchAccess } from './use-workers-observations';

/**
 * The session a link or a row's details control selects, read by `workbench.get`. Like the list it
 * is admin-only, so nothing is read before the gateway has shown it serves this principal. Anyone
 * else goes on to the rows they may list: Runs for a run, and All for the rest.
 */
export function useWorkbenchInspector(focused: boolean, listAccess: WorkbenchAccess) {
  const [selected, setSelected] = useViewChoice(WORKBENCH_SEL_FIELD);
  const [pane, setPane] = useViewChoice(WORKBENCH_PANE_FIELD, 'replace');
  const key = isWorkbenchRowKey(selected) ? selected : undefined;
  const { access, error: accessError } = useProbedAccess(focused && Boolean(selected), listAccess);
  const query = useMemo(
    () =>
      key && access === 'served'
        ? resourceQuery<WorkbenchGetResult>(Methods.WORKBENCH_GET, { key })
        : undefined,
    [access, key],
  );
  const observation = useHeldRead(focused, query);
  const inspect = useCallback((next: WorkbenchRowKey) => setSelected(next), [setSelected]);
  const close = useCallback(() => {
    setPane('');
    setSelected('');
  }, [setPane, setSelected]);
  const update = useViewUpdate();
  useEffect(() => {
    if (!focused || !selected || access !== 'refused') return;
    update((values) => {
      values.set(WORKBENCH_SEL_FIELD, '');
      values.set(WORKBENCH_PANE_FIELD, '');
      values.set(WORKBENCH_FACET_FIELD, selected.startsWith('run:') ? 'runs' : 'all');
      values.set(WORKBENCH_KIND_FIELD, 'all');
    }, 'replace');
  }, [access, focused, selected, update]);
  const error = key
    ? (accessError ?? observation.error?.message)
    : 'This link does not name a session.';
  const result = key && access === 'served' ? observation.data : undefined;
  // Details open once it is known they may be read, so a refused card never flashes by.
  const shown = access === 'served' || accessError ? selected : '';
  // One identity per change, so unrelated screen updates do not re-render the rows.
  return useMemo(
    () => ({ close, error, inspect, pane, result, selected: shown, setPane }),
    [close, error, inspect, pane, result, setPane, shown],
  );
}

export type WorkbenchInspector = ReturnType<typeof useWorkbenchInspector>;
