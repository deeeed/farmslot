import { html, nothing } from 'lit';

import { type GatewayBuildFacts, nodeDriftDetail, type NodeInfo } from '@farmslot/protocol';

/**
 * Amber badge for a compatible node that runs older code than the gateway (`NODE BEHIND`) or whose
 * native host still waits to refresh (`HOST REFRESH PENDING`). Incompatible nodes keep their own
 * badge; current, ahead and unknown nodes show none here.
 */
export function renderNodeDriftBadge(
  machine: string,
  info: NodeInfo | undefined,
  gateway: GatewayBuildFacts,
) {
  if (!info || info.versionMatch === false) return nothing;
  // A pending host refresh is named first: a refresh is already scheduled, so another restart is
  // not the next step. The tooltip still says when the node is behind as well.
  const label = info.nativeHostSkew
    ? 'HOST REFRESH PENDING'
    : info.freshness === 'behind'
      ? 'NODE BEHIND'
      : undefined;
  if (!label) return nothing;
  return html`<span
    class="node-badge drift"
    data-testid="fleet-node-drift-badge"
    data-freshness=${info.freshness ?? 'unknown'}
    title=${nodeDriftDetail(machine, info, gateway)}
    >${label}</span
  >`;
}
