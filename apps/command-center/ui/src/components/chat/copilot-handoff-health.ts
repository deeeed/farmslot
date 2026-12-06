import type { MachineHealth, ProviderCliHealth, SlotHealth, SlotStatus } from '@farmslot/protocol';

export interface CopilotSlotPromptInput {
  slot: string;
  project?: string | null;
  machine?: string | null;
  repo?: string | null;
  branch?: string | null;
  lifecycle?: SlotStatus['lifecycle'];
  phase?: SlotStatus['phase'];
  warm?: boolean;
  dispatchable?: boolean;
  health?: Partial<SlotHealth> | null;
  repoBlocker?: string | null;
  configError?: string | null;
  workspaceError?: string | null;
  missingFromPool?: boolean;
  heldReason?: string | null;
  resourceRollup?: SlotStatus['resourceRollup'];
  prHealth?: SlotStatus['prHealth'];
  currentRunId?: string | null;
  failingChecks?: readonly string[];
}

export function failingProviderCliEntries(
  entries: ProviderCliHealth[] | undefined,
): ProviderCliHealth[] {
  if (!entries?.length) return [];
  return entries.filter(
    (entry) => !entry.ok || (entry.status !== undefined && entry.status !== 'verified'),
  );
}

export function isMachineUnhealthy(machine: MachineHealth | undefined): boolean {
  if (!machine) return false;
  if (!machine.online) return true;
  if (machine.headroom !== 'green') return true;
  if (failingProviderCliEntries(machine.providerCliHealth).length > 0) return true;
  if (machine.workerCliHealth && !machine.workerCliHealth.ok) return true;
  const tcpSeverity = machine.system?.tcp?.severity;
  if (tcpSeverity === 'warning' || tcpSeverity === 'critical') return true;
  return false;
}

function isIncompleteFixtureRatio(raw: string): boolean {
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(raw.trim());
  if (!match) return false;
  const ready = Number(match[1]);
  const total = Number(match[2]);
  return Number.isFinite(ready) && Number.isFinite(total) && total > 0 && ready < total;
}

function isOffProbe(raw: string): boolean {
  const upper = raw.trim().toUpperCase();
  return upper === 'OFF' || upper.endsWith(':OFF');
}

function isProbeFailure(raw: string): boolean {
  const upper = raw.trim().toUpperCase();
  return upper.includes('FAIL') || upper.includes('ERR') || upper.includes('STALE');
}

export function isSlotProbeUnhealthy(slot: CopilotSlotPromptInput): boolean {
  const phase = String(slot.phase ?? '');
  const expectActiveProbes =
    (slot.lifecycle === 'busy' || slot.warm === true) &&
    phase !== 'releasing' &&
    phase !== 'cleanup';
  if (!slot.health) return false;
  const entries: Array<[string, string | undefined]> = [
    ['ssh', slot.health.ssh],
    ['device', slot.health.device],
    ['devserver', slot.health.devserver],
    ['cdp', slot.health.cdp],
    ['fixtures', slot.health.fixtures],
  ];
  for (const [key, raw] of entries) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed === '-' ||
      trimmed === 'OK' ||
      trimmed === 'LOCAL' ||
      trimmed === 'Wallet'
    ) {
      continue;
    }
    if (isProbeFailure(trimmed)) return true;
    if (key === 'fixtures' && isIncompleteFixtureRatio(trimmed)) return true;
    if (isOffProbe(trimmed) && (key === 'ssh' || expectActiveProbes)) return true;
  }
  return false;
}

export function isSlotUnhealthy(slot: CopilotSlotPromptInput | undefined): boolean {
  if (!slot) return false;
  if (slot.failingChecks?.some((check) => check.trim().length > 0)) return true;
  if (isSlotProbeUnhealthy(slot)) return true;
  if (slot.repoBlocker || slot.configError || slot.workspaceError || slot.missingFromPool) {
    return true;
  }
  if (slot.resourceRollup === 'stale' || slot.resourceRollup === 'partial') return true;
  if (slot.prHealth?.conflict) return true;
  if (slot.prHealth && slot.prHealth.ciFailed > 0) return true;
  return false;
}
