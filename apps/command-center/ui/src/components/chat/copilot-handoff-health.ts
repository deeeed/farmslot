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

function isFailingSlotProbe(key: string, trimmed: string, expectActiveProbes: boolean): boolean {
  if (!trimmed || trimmed === '-' || trimmed === 'OK' || trimmed === 'LOCAL') return false;
  if (trimmed === 'Wallet') return false;
  if (isProbeFailure(trimmed)) return true;
  if (key === 'fixtures' && isIncompleteFixtureRatio(trimmed)) return true;
  return isOffProbe(trimmed) && (key === 'ssh' || expectActiveProbes);
}

function collectSlotProbeFailures(
  health: Partial<SlotHealth>,
  expectActiveProbes: boolean,
): string[] {
  const checks: string[] = [];
  const entries: Array<[string, string | undefined]> = [
    ['ssh', health.ssh],
    ['device', health.device],
    ['devserver', health.devserver],
    ['cdp', health.cdp],
    ['fixtures', health.fixtures],
  ];
  for (const [key, raw] of entries) {
    if (!raw) continue;
    const trimmed = raw.trim();
    if (isFailingSlotProbe(key, trimmed, expectActiveProbes)) {
      checks.push(`${key}=${trimmed}`);
    }
  }
  return checks;
}

function collectSlotStateBlockers(slot: CopilotSlotPromptInput): string[] {
  const checks: string[] = [];
  if (slot.repoBlocker) checks.push('repoBlocker present');
  if (slot.configError) checks.push('configError present');
  if (slot.workspaceError) checks.push('workspaceError present');
  if (slot.missingFromPool) checks.push('missingFromPool');
  if (slot.resourceRollup === 'stale' || slot.resourceRollup === 'partial') {
    checks.push(`resources=${slot.resourceRollup}`);
  }
  if (slot.prHealth?.conflict) checks.push(`PR #${slot.prHealth.pr} merge conflict`);
  if (slot.prHealth && slot.prHealth.ciFailed > 0) {
    checks.push(`PR #${slot.prHealth.pr} CI failed (${slot.prHealth.ciFailed})`);
  }
  return checks;
}

/**
 * Single source of truth for slot health classification shared between the
 * fleet card/row "Ask Co-Pilot" trigger and the Co-Pilot diagnostic prompt builder.
 */
export function collectRawSlotFailingHealthChecks(
  slot: CopilotSlotPromptInput,
  formatCheck: (raw: string) => string | null = (raw) => raw.trim() || null,
): string[] {
  const checks: string[] = [];
  if (slot.failingChecks?.length) {
    for (const check of slot.failingChecks) {
      const cleaned = formatCheck(check);
      if (cleaned) checks.push(cleaned);
    }
  }
  const phase = String(slot.phase ?? '');
  const expectActiveProbes =
    (slot.lifecycle === 'busy' || slot.warm === true) &&
    phase !== 'releasing' &&
    phase !== 'cleanup';
  if (slot.health) {
    checks.push(...collectSlotProbeFailures(slot.health, expectActiveProbes));
  }
  checks.push(...collectSlotStateBlockers(slot));
  return checks;
}

export function isSlotUnhealthy(slot: CopilotSlotPromptInput | undefined): boolean {
  if (!slot) return false;
  return collectRawSlotFailingHealthChecks(slot).length > 0;
}

export async function dispatchLazySlotCopilotHandoff(
  target: EventTarget,
  slot: SlotStatus,
): Promise<void> {
  try {
    const { buildSlotCopilotPrompt, dispatchCopilotPromptRequest } =
      await import('./copilot-handoff-prompts.js');
    const runId = slot.currentRunId ?? undefined;
    dispatchCopilotPromptRequest(target, {
      prompt: buildSlotCopilotPrompt(slot),
      intent: 'diagnostic-readonly',
      sourceSurface: 'fleet',
      ...(runId ? { runId } : {}),
      contextOverride: {
        surfaceId: 'fleet',
        ...(runId ? { selectedRunId: runId } : {}),
        affordances: ['fleet-slot-diagnosis', 'remediation-proposal'],
      },
    });
  } catch (error: unknown) {
    // Recoverable lazy chunk load failure on button click; keep the fleet card responsive.
    console.warn('[copilot-handoff] failed to load slot diagnostic prompt:', error);
  }
}

export async function dispatchLazyMachineCopilotHandoff(
  target: EventTarget,
  health: MachineHealth,
): Promise<void> {
  try {
    const { buildMachineCopilotPrompt, dispatchCopilotPromptRequest } =
      await import('./copilot-handoff-prompts.js');
    dispatchCopilotPromptRequest(target, {
      prompt: buildMachineCopilotPrompt(health),
      intent: 'diagnostic-readonly',
      sourceSurface: 'fleet',
      contextOverride: {
        surfaceId: 'fleet',
        affordances: ['fleet-machine-diagnosis', 'remediation-proposal'],
      },
    });
  } catch (error: unknown) {
    // Recoverable lazy chunk load failure on button click; keep the fleet group responsive.
    console.warn('[copilot-handoff] failed to load machine diagnostic prompt:', error);
  }
}
