import type {
  ChatClientContext,
  ChatSendIntent,
  MachineHealth,
  PendingDecision,
  ProviderCliHealth,
  SlotHealth,
  SlotStatus,
} from '@farmslot/protocol';

export const MAX_COPILOT_PROMPT_LENGTH = 1600;

export interface CopilotPromptRequestDetail {
  prompt: string;
  intent?: ChatSendIntent;
  runId?: string;
  stepName?: string;
  sourceSurface?: string;
  contextOverride?: Partial<ChatClientContext>;
}

export type CopilotDecisionPromptInput = Pick<
  PendingDecision,
  'id' | 'type' | 'title' | 'actions'
> & {
  description?: string | null;
  slotId?: string | null;
  runId?: string | null;
  runMeta?: PendingDecision['runMeta'];
};

export interface CopilotSlotPromptInput {
  slot: string;
  project?: string | null;
  machine?: string | null;
  repo?: string | null;
  branch?: string | null;
  lifecycle?: SlotStatus['lifecycle'];
  phase?: SlotStatus['phase'];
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

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED]',
  },
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,})/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,})/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\b(AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED]',
  },
  {
    pattern:
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*([=:])\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
    replacement: '$1$2[REDACTED]',
  },
];

export function sanitizeCopilotPromptText(text: string): string {
  let sanitized = text.replace(/\r\n?/g, '\n');
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.replace(/[ \t]+/g, ' ').trim();
}

export function capCopilotPrompt(text: string, maxLength = MAX_COPILOT_PROMPT_LENGTH): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, Math.max(0, maxLength));
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function summarizeField(value: string | null | undefined, maxLength: number): string | null {
  if (!value) return null;
  const sanitized = sanitizeCopilotPromptText(value).replace(/\n+/g, ' ');
  if (!sanitized) return null;
  return capCopilotPrompt(sanitized, maxLength);
}

function failingProviderCliEntries(entries: ProviderCliHealth[] | undefined): ProviderCliHealth[] {
  if (!entries?.length) return [];
  return entries.filter(
    (entry) => !entry.ok || (entry.status !== undefined && entry.status !== 'verified'),
  );
}

function formatProviderCliIssue(entry: ProviderCliHealth): string {
  const name = entry.packageName || entry.root;
  const status = entry.status ?? (entry.ok ? 'verified' : 'mismatch');
  const reason = entry.confirmedMismatch?.reason ?? entry.reason;
  const parts = [`${name} (${status}, expected ${entry.expectedVersion})`];
  if (reason) parts.push(summarizeField(reason, 180) ?? '');
  return parts.filter(Boolean).join(': ');
}

function formatTcpWarning(machine: MachineHealth): string | null {
  const tcp = machine.system?.tcp;
  if (!tcp || tcp.severity === 'ok') return null;
  if (tcp.severity === 'unknown') {
    const err = summarizeField(tcp.error, 160) ?? 'unreadable';
    return `unknown (${err})`;
  }
  const topOwners = tcp.topProcesses
    .slice(0, 3)
    .map((owner) => `${owner.command} pid ${owner.pid}: ${owner.connections}`)
    .join(', ');
  return `${tcp.severity}: ${tcp.total} connections (${tcp.established} ESTABLISHED + ${tcp.timeWait} TIME_WAIT), ephemeral capacity ${tcp.ephemeralCapacity}${topOwners ? `; top owners: ${topOwners}` : ''}`;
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

export function collectSlotFailingHealthChecks(slot: CopilotSlotPromptInput): string[] {
  const checks: string[] = [];
  if (slot.failingChecks?.length) {
    for (const check of slot.failingChecks) {
      const cleaned = summarizeField(check, 160);
      if (cleaned) checks.push(cleaned);
    }
  }
  if (slot.health) {
    const entries: Array<[string, string | undefined]> = [
      ['ssh', slot.health.ssh],
      ['device', slot.health.device],
      ['devserver', slot.health.devserver],
      ['cdp', slot.health.cdp],
      ['fixtures', slot.health.fixtures],
    ];
    for (const [key, raw] of entries) {
      if (!raw || raw === '-' || raw === 'OK' || raw === 'LOCAL' || raw === 'Wallet') continue;
      const upper = raw.toUpperCase();
      if (
        upper.includes('FAIL') ||
        upper.includes('ERROR') ||
        upper.includes('STALE') ||
        (key === 'ssh' && upper === 'OFF')
      ) {
        checks.push(`${key}=${raw}`);
      }
    }
  }
  if (slot.repoBlocker) checks.push(`repoBlocker: ${summarizeField(slot.repoBlocker, 160)}`);
  if (slot.configError) checks.push(`configError: ${summarizeField(slot.configError, 160)}`);
  if (slot.workspaceError) {
    checks.push(`workspaceError: ${summarizeField(slot.workspaceError, 160)}`);
  }
  if (slot.missingFromPool) checks.push('missingFromPool');
  if (slot.resourceRollup === 'stale' || slot.resourceRollup === 'partial') {
    checks.push(`resources=${slot.resourceRollup}`);
  }
  if (slot.prHealth?.conflict) checks.push(`PR #${slot.prHealth.pr} merge conflict`);
  if (slot.prHealth && slot.prHealth.ciFailed > 0) {
    checks.push(`PR #${slot.prHealth.pr} CI failed (${slot.prHealth.ciFailed})`);
  }
  if (slot.lifecycle === 'ready' && slot.dispatchable === false && checks.length === 0) {
    checks.push('blocked (not dispatchable)');
  }
  return checks;
}

export function isSlotUnhealthy(slot: CopilotSlotPromptInput | undefined): boolean {
  if (!slot) return false;
  return collectSlotFailingHealthChecks(slot).length > 0;
}

export function buildDecisionCopilotPrompt(decision: CopilotDecisionPromptInput): string {
  const runId = decision.runId ?? decision.runMeta?.runId ?? null;
  const title = summarizeField(decision.title, 200) ?? decision.id;
  const description = summarizeField(decision.description, 360);
  const actionIds = decision.actions.map((action) => action.id).filter(Boolean);

  const lines = [
    `Diagnose pending decision ${decision.id} (${decision.type}): ${title}`,
    runId ? `Run ID: ${runId}` : '',
    decision.slotId ? `Slot: ${decision.slotId}` : '',
    description ? `Summary: ${description}` : '',
    actionIds.length > 0 ? `Available actions: ${actionIds.join(', ')}` : '',
    'Inspect the current decision and run evidence first, explain what happened, and recommend which action to take (read-only advice; do not resolve the decision for me).',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

export function buildMachineCopilotPrompt(machine: MachineHealth): string {
  const providerIssues = failingProviderCliEntries(machine.providerCliHealth).map(
    formatProviderCliIssue,
  );
  const workerIssue =
    machine.workerCliHealth && !machine.workerCliHealth.ok
      ? (summarizeField(machine.workerCliHealth.reason, 180) ?? 'unhealthy')
      : null;
  const tcpWarning = formatTcpWarning(machine);
  const sys = machine.system;
  const metrics = sys
    ? `CPU ${sys.cpuPercent}%, MEM ${sys.memoryPercent}% (${sys.memoryUsedGb}/${sys.memoryTotalGb} GB), DSK ${sys.diskPercent}%${sys.thermalPressure && sys.thermalPressure !== 'nominal' ? `, thermal ${sys.thermalPressure}` : ''}`
    : null;

  const lines = [
    `Diagnose machine "${machine.machine}" in #fleet.`,
    `Status: ${machine.online ? 'online' : 'offline'}, headroom: ${machine.headroom}`,
    metrics ? `Metrics: ${metrics}` : '',
    providerIssues.length > 0 ? `Provider CLI health issues: ${providerIssues.join('; ')}` : '',
    workerIssue ? `Worker CLI health issue: ${workerIssue}` : '',
    tcpWarning ? `TCP warning: ${tcpWarning}` : '',
    'Explain what is causing this machine degradation or warning and recommend safe, read-only-first remediation steps.',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

export function buildSlotCopilotPrompt(slot: CopilotSlotPromptInput): string {
  const failingChecks = collectSlotFailingHealthChecks(slot);
  const repoBranch = [slot.repo, slot.branch].filter(Boolean).join(' @ ');
  const state = [slot.lifecycle, slot.phase].filter(Boolean).join('/');
  const heldReason = summarizeField(slot.heldReason, 160);

  const lines = [
    `Diagnose unhealthy or blocked slot "${slot.slot}" in #fleet.`,
    slot.project ? `Project: ${slot.project}` : '',
    slot.machine ? `Machine: ${slot.machine}` : '',
    state ? `State: ${state}` : '',
    repoBranch ? `Repo/Branch: ${repoBranch}` : '',
    slot.currentRunId ? `Run ID: ${slot.currentRunId}` : '',
    heldReason ? `Held reason: ${heldReason}` : '',
    failingChecks.length > 0 ? `Failing health checks: ${failingChecks.join('; ')}` : '',
    'Inspect this slot and explain why it is unhealthy or blocked, then recommend safe remediation steps.',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

export function dispatchCopilotPromptRequest(
  target: EventTarget,
  detail: CopilotPromptRequestDetail,
): boolean {
  return target.dispatchEvent(
    new CustomEvent<CopilotPromptRequestDetail>('copilot-prompt-request', {
      detail,
      bubbles: true,
      composed: true,
    }),
  );
}
