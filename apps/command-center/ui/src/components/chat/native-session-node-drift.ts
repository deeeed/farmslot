import {
  type NativeSessionExecutionNode,
  type NativeSessionInfo,
  nodeDeployCommand,
  nodeNeedsRefresh,
} from '@farmslot/protocol';

/**
 * Why the node hosting this session needs attention, for its header badge: the node runs an
 * older or incompatible build, or its native host waits to refresh. Undefined when it is fine.
 */
export function sessionNodeDrift(
  session: Pick<NativeSessionInfo, 'executionNodeId'> | undefined,
  executionNodes?: readonly Pick<
    NativeSessionExecutionNode,
    'executionNodeId' | 'freshness' | 'freshnessReason' | 'hostUpdatePending'
  >[],
): string | undefined {
  const id = session?.executionNodeId;
  const row = id ? executionNodes?.find((node) => node.executionNodeId === id) : undefined;
  if (!id || !row) return undefined;
  if (!nodeNeedsRefresh({ freshness: row.freshness, nativeHostSkew: row.hostUpdatePending }))
    return undefined;
  const redeploy = row.freshness === 'behind' || row.freshness === 'incompatible';
  return [
    redeploy ? `Node ${row.freshness}: ${row.freshnessReason ?? ''}`.trim() : undefined,
    row.hostUpdatePending
      ? 'Native host refresh pending: it loads the new runtime once its sessions go idle.'
      : undefined,
    redeploy ? `Update: ${nodeDeployCommand(id)}` : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}
