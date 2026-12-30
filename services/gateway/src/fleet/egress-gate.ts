// fleet/egress-gate.ts: a host whose outbound network is down takes no new worker and no stuck
// nudge, since either would only burn failed model API calls. It lifts by itself on recovery.
import { egressFailureText } from '@farmslot/protocol';

import { getMachineHealth } from './node-health.js';

/** An older check says nothing about the network now: a canary that stopped must not hold work. */
const EGRESS_STALE_MS = 5 * 60_000;

/** Why `machine` cannot reach the internet; null when it can, or nothing recent says otherwise. */
export function hostEgressBlocker(machine: string, now = Date.now()): string | null {
  const health = getMachineHealth(machine);
  const egress = health?.online ? health.system?.egress : undefined;
  if (egress?.status !== 'down' || now - Date.parse(egress.checkedAt) > EGRESS_STALE_MS)
    return null;
  return `host ${machine} has no outbound network (${egressFailureText(egress)})`;
}
