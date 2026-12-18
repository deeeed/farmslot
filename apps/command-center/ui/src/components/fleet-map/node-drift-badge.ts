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
  const label =
    info.freshness === 'behind'
      ? 'NODE BEHIND'
      : info.nativeHostSkew
        ? 'HOST REFRESH PENDING'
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
