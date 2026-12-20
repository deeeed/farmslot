import { useCallback, useMemo } from 'react';

import {
  isWorkbenchRowKey,
  Methods,
  WORKBENCH_PANE_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchGetResult,
  type WorkbenchRowKey,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';

import { useHeldRead } from './use-held-read';
import { useProbedAccess } from './use-probed-access';
import type { WorkbenchAccess } from './use-workers-observations';

/**
 * The session a link or a row's details control selects, read by `workbench.get`. Like the list it
 * is admin-only, so nothing is read before the gateway has shown it serves this principal.
 */
export function useWorkbenchInspector(focused: boolean, listAccess: WorkbenchAccess) {
  const [selected, setSelected] = useViewChoice(WORKBENCH_SEL_FIELD);
  const [pane, setPane] = useViewChoice(WORKBENCH_PANE_FIELD, 'replace');
  const key = isWorkbenchRowKey(selected) ? selected : undefined;
  const { access, error: accessError } = useProbedAccess(focused && Boolean(key), listAccess);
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
  const error = !key
    ? 'This link does not name a session.'
    : access === 'refused'
      ? 'Session details need access to the workbench.'
      : (accessError ?? observation.error?.message);
  const result = key && access !== 'refused' ? observation.data : undefined;
  // One identity per change, so unrelated screen updates do not re-render the rows.
  return useMemo(
    () => ({ close, error, inspect, pane, result, selected, setPane }),
    [close, error, inspect, pane, result, selected, setPane],
  );
}

export type WorkbenchInspector = ReturnType<typeof useWorkbenchInspector>;
