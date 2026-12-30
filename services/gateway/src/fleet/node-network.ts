// fleet/node-network.ts: network alerts for node health samples, TCP pressure and outbound reachability.
import { egressFailureText, type MachineHealth, type NodeSystemMetrics } from '@farmslot/protocol';
import { formatTcpSnapshotDetail } from '@farmslot/protocol/node/tcp-metrics';

import { reportGatewayWarning } from '../chat/copilot-observer.js';

/** Warn once each time a sample's TCP or egress state changes into an unhealthy one. */
export function applyNetworkAlerts(
  next: MachineHealth,
  previous: NodeSystemMetrics | undefined,
): void {
  const { machine, system } = next;
  if (!system) return;
  const tcp = system.tcp;
  if (tcp && tcp.severity !== 'ok' && tcp.severity !== previous?.tcp?.severity) {
    const detail = tcp.severity === 'unknown' ? tcp.error : formatTcpSnapshotDetail(tcp);
    reportGatewayWarning(
      'node.tcp-pressure',
      `Node ${machine} TCP ${tcp.severity}: ${detail}`,
      tcp.severity === 'critical' ? 'error' : 'warn',
    );
  }
  // A sample without a check (an older node beside this gateway's own sampler) keeps the last one.
  system.egress ??= previous?.egress;
  const egress = system.egress;
  if (!egress || egress.status === (previous?.egress?.status ?? 'ok')) return;
  if (egress.status === 'ok') {
    console.log(`[node-health] node ${machine} outbound network recovered`);
    return;
  }
  reportGatewayWarning(
    'node.egress',
    egress.status === 'down'
      ? `Node ${machine} has no outbound network: ${egressFailureText(egress)}. New runs and stuck nudges are held there until it recovers; check its VPN and DNS.`
      : `Node ${machine} outbound network is degraded: ${egressFailureText(egress)}`,
    egress.status === 'down' ? 'error' : 'warn',
  );
}
