import {
  COMPUTER_USE_CLAIM_ID,
  type ComputerUseStopReason,
  type NodeComputerUseHealth,
  type RuntimeCapabilityCatalogEntry,
} from '@farmslot/protocol';

const STOP_REASONS: Record<ComputerUseStopReason, string> = {
  released: 'the run released it',
  revoked: 'a person stopped it',
  expired: 'its time limit passed',
  idle: 'nothing used it for a while',
  'screen-locked': 'the Mac was locked',
  'focus-moved': 'another app came to the front',
  'driver-exited': 'the driver exited',
  'link-lost': 'the node lost its gateway',
  'node-stopped': 'the node service stopped',
  'node-crashed': 'the node service crashed',
};

export interface ComputerUseView {
  status: NodeComputerUseHealth['status'] | 'unknown';
  label: string;
  facts: Array<[name: string, value: string]>;
  blockers: string[];
  /** A person has to allow each run on this Mac, and nobody holds it now. */
  needsApproval: boolean;
}

export function claimsComputerUse(entry: Pick<RuntimeCapabilityCatalogEntry, 'cost'>): boolean {
  return entry.cost.resources.some(({ id }) => id === COMPUTER_USE_CLAIM_ID);
}

/** What a person needs to know about one Mac's screen, in words. */
export function computerUseView(health: NodeComputerUseHealth | undefined): ComputerUseView {
  if (!health)
    return {
      status: 'unknown',
      label: 'Not reported',
      facts: [['State', 'Computer use is off on this machine, or its node is not connected.']],
      blockers: [],
      needsApproval: false,
    };
  const { lease, lastStop, status, version } = health;
  const facts: ComputerUseView['facts'] = [
    [
      'Held by',
      lease
        ? `run ${lease.runId} on ${lease.slotId}, until ${new Date(lease.expiresAt).toLocaleTimeString()}`
        : 'nobody',
    ],
  ];
  if (lastStop)
    facts.push([
      'Last stop',
      `${STOP_REASONS[lastStop.reason]}${lastStop.clean ? '' : '; something is still running'}`,
    ]);
  if (version) facts.push(['Driver', `cua-driver ${version}`]);
  if (health.policy === 'attended') facts.push(['Policy', 'a person allows each run']);
  return {
    status,
    label: lease
      ? 'In use'
      : { ready: 'Ready', blocked: 'Blocked', absent: 'Not installed' }[status],
    facts,
    blockers: health.blockers,
    needsApproval: health.policy === 'attended' && !lease,
  };
}
