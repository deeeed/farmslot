import { Methods, type WorkbenchListResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useHeldRead } from './use-held-read';
import type { WorkbenchAccess } from './use-workers-observations';

const PROBE_QUERY = resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, { limit: 1 });

/**
 * Settles `access` for details opened where no list was read, as under Tmux: one row of the list
 * says whether the gateway serves this principal, so it is never asked for details it refuses.
 */
export function useProbedAccess(
  wanted: boolean,
  access: WorkbenchAccess,
): { access: WorkbenchAccess; error?: string } {
  const probe = useHeldRead(wanted, access === 'unasked' ? PROBE_QUERY : undefined);
  if (access !== 'unasked') return { access };
  if (probe.data) return { access: 'served' };
  if (probe.error?.code === 'AUTH_FORBIDDEN') return { access: 'refused' };
  return { access: 'asking', error: probe.error?.message };
}
