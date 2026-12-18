import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type FleetPRRepairWorktreeEntry,
  type FleetPRRepairWorktreeHost,
  Methods,
  projectFleetPRRepairWorktrees,
  type PRWatchListResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useConnectionStore } from '../../store/connection';

import { repairWorktreePruneParams } from './fleet-repair-worktrees-model';

const prWatchFleetQuery = resourceQuery<PRWatchListResult>(Methods.PR_WATCH_LIST);
const EMPTY_HOSTS: ReadonlyMap<string, FleetPRRepairWorktreeHost> = new Map();

/** A prune rejection, bound to the workspace it targeted. */
export interface RepairWorktreePruneFailure {
  machine: string;
  workspaceId: string;
  message: string;
}

export interface FleetRepairWorktrees {
  hosts: ReadonlyMap<string, FleetPRRepairWorktreeHost>;
  pruning: ReadonlySet<string>;
  failure?: RepairWorktreePruneFailure;
  prune: (entry: FleetPRRepairWorktreeEntry) => void;
}

/**
 * Host-level zero-slot repair worktrees from the shared prWatch.list cache
 * (kept current by prWatch.updated). Prune results arrive through the same cache.
 */
export function useFleetRepairWorktrees(): FleetRepairWorktrees {
  const client = useConnectionStore((state) => state.client);
  const watches = useResourceQuery(prWatchFleetQuery);
  const monitors = watches.data?.monitors;
  const hosts = useMemo(
    () => (monitors?.length ? projectFleetPRRepairWorktrees(monitors) : EMPTY_HOSTS),
    [monitors],
  );
  const [pruning, setPruning] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<RepairWorktreePruneFailure>();
  const inFlight = useRef(new Set<string>());
  const clientRef = useRef(client);
  clientRef.current = client;
  // A different gateway connection owns different worktrees; drop the old rejection.
  useEffect(() => setFailure(undefined), [client]);
  const prune = useCallback(
    (entry: FleetPRRepairWorktreeEntry) => {
      if (!client || client.connectionState !== 'connected') return;
      if (!entry.canPrune || inFlight.current.has(entry.workspaceId)) return;
      inFlight.current.add(entry.workspaceId);
      setPruning(new Set(inFlight.current));
      setFailure(undefined);
      client
        .request(Methods.PR_WATCH_PRUNE_WORKSPACE, repairWorktreePruneParams(entry), 120_000)
        .catch((reason: unknown) => {
          // The gateway rejects stale revisions and active-repair ownership; show its reason.
          if (clientRef.current !== client) return;
          setFailure({
            machine: entry.machine,
            workspaceId: entry.workspaceId,
            message: reason instanceof Error ? reason.message : String(reason),
          });
        })
        .finally(() => {
          inFlight.current.delete(entry.workspaceId);
          setPruning(new Set(inFlight.current));
        });
    },
    [client],
  );
  return useMemo(
    () => ({ hosts, pruning, ...(failure ? { failure } : {}), prune }),
    [hosts, pruning, failure, prune],
  );
}
