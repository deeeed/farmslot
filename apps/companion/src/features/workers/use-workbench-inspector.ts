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

/** The session a link or a row's details control selects, read by `workbench.get`. */
export function useWorkbenchInspector(focused: boolean) {
  const [selected, setSelected] = useViewChoice(WORKBENCH_SEL_FIELD);
  const [pane, setPane] = useViewChoice(WORKBENCH_PANE_FIELD, 'replace');
  const key = isWorkbenchRowKey(selected) ? selected : undefined;
  const query = useMemo(
    () => (key ? resourceQuery<WorkbenchGetResult>(Methods.WORKBENCH_GET, { key }) : undefined),
    [key],
  );
  const observation = useHeldRead(focused, query);
  const inspect = useCallback((next: WorkbenchRowKey) => setSelected(next), [setSelected]);
  const close = useCallback(() => {
    setPane('');
    setSelected('');
  }, [setPane, setSelected]);
  const error = key ? observation.error?.message : 'This link does not name a session.';
  const result = key ? observation.data : undefined;
  // One identity per change, so unrelated screen updates do not re-render the rows.
  return useMemo(
    () => ({ close, error, inspect, pane, result, selected, setPane }),
    [close, error, inspect, pane, result, selected, setPane],
  );
}

export type WorkbenchInspector = ReturnType<typeof useWorkbenchInspector>;
