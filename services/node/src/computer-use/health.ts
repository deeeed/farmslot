// health.ts: what this node tells the gateway about its screen.
import type {
  ComputerUseDriverPin,
  ComputerUsePolicy,
  NodeComputerUseHealth,
} from '@farmslot/protocol';

import type { LeaseRecord } from './lease-file.js';
import { type HostReadiness, permissionBlockers } from './readiness.js';

export interface HealthFacts {
  policy: ComputerUsePolicy;
  pin: ComputerUseDriverPin | null;
  host: HostReadiness | null;
  permissions: { accessibility: boolean; screenRecording: boolean } | null;
  lease: LeaseRecord | undefined;
  lastStop: NodeComputerUseHealth['lastStop'];
  /** Processes a teardown could not end, in words. */
  leftover: string | null;
}

export function describeHealth(facts: HealthFacts): NodeComputerUseHealth {
  const { host, permissions, lease, leftover, lastStop } = facts;
  const blockers = [
    ...(leftover ? [leftover] : []),
    ...(host?.blockers ?? []),
    ...(permissions ? permissionBlockers(permissions) : []),
  ];
  if (host?.installed && !permissions && !blockers.length)
    blockers.push('The macOS permissions of CuaDriver have not been read yet.');
  return {
    status: !host?.installed ? 'absent' : blockers.length ? 'blocked' : 'ready',
    policy: facts.policy,
    ...(facts.pin ? { version: facts.pin.version } : {}),
    ...(host?.sha256 ? { sha256: host.sha256 } : {}),
    ...permissions,
    ...(host ? { audioInputs: host.audioInputs } : {}),
    lockedScreenRefusalVerified: host?.receiptValid ?? false,
    ...(host?.receipt ? { lockedScreenReceipt: host.receipt } : {}),
    ...(lease
      ? {
          lease: {
            leaseId: lease.leaseId,
            runId: lease.runId,
            slotId: lease.slotId,
            expiresAt: lease.expiresAt,
          },
        }
      : {}),
    ...(lastStop ? { lastStop } : {}),
    blockers,
    checkedAt: new Date().toISOString(),
  };
}
