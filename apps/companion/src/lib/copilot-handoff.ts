import type {
  DecisionAction,
  MachineHealth,
  PendingDecision,
  ProviderCliHealth,
  Run,
  RunDecision,
  RunListRow,
} from '@farmslot/protocol';

export const MAX_COMPANION_COPILOT_DRAFT_LENGTH = 600;

export type CompanionRunCopilotInput = Pick<
  Run | RunListRow,
  'id' | 'ticketOrPr' | 'flowType' | 'status' | 'slotId' | 'steps'
> & {
  error?: string | null;
  summary?: string | null;
};

export interface CompanionDecisionCopilotInput {
  id: string;
  type: PendingDecision['type'] | RunDecision['type'] | string;
  title: string;
  description?: string | null;
  runId?: string | null;
  slotId?: string | null;
  runMeta?: PendingDecision['runMeta'];
  actions?: ReadonlyArray<Pick<DecisionAction, 'id' | 'label'>>;
}

export interface CopilotHandoffRoute {
  pathname: '/(tabs)/copilot';
  params: { draft: string };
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

export function sanitizeCompanionDraftText(text: string): string {
  let sanitized = text.replace(/\r\n?/g, '\n');
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  return sanitized.replace(/[ \t]+/g, ' ').trim();
}

export function capCompanionDraft(
  text: string,
  maxLength = MAX_COMPANION_COPILOT_DRAFT_LENGTH,
): string {
  const cleaned = sanitizeCompanionDraftText(text);
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, Math.max(0, maxLength));
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

function compactField(value: string | null | undefined, maxLength: number): string | null {
  if (!value) return null;
  const cleaned = sanitizeCompanionDraftText(value).replace(/\n+/g, ' ');
  if (!cleaned) return null;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function failingProviderCli(entries: ProviderCliHealth[] | undefined): ProviderCliHealth[] {
  if (!entries?.length) return [];
  return entries.filter(
    (entry) => !entry.ok || (entry.status !== undefined && entry.status !== 'verified'),
  );
}

export function isCompanionMachineUnhealthy(machine: MachineHealth | undefined): boolean {
  if (!machine) return false;
  if (!machine.online) return true;
  if (machine.headroom !== 'green') return true;
  if (failingProviderCli(machine.providerCliHealth).length > 0) return true;
  if (machine.workerCliHealth && !machine.workerCliHealth.ok) return true;
  const tcpSeverity = machine.system?.tcp?.severity;
  if (tcpSeverity === 'warning' || tcpSeverity === 'critical') return true;
  return false;
}

export function buildCompanionRunCopilotDraft(run: CompanionRunCopilotInput): string {
  const failedSteps = run.steps
    .filter((step) => step.status === 'failed')
    .map((step) => step.name)
    .slice(0, 4);
  const errorText = compactField(run.error, 140);
  const summaryText = compactField(run.summary, 100);
  const lines = [
    `Inspect run ${run.id} (${run.flowType}, status: ${run.status}) for ${run.ticketOrPr}.`,
    run.slotId ? `Slot: ${run.slotId}` : '',
    summaryText ? `Summary: ${summaryText}` : '',
    failedSteps.length > 0 ? `Failed steps: ${failedSteps.join(', ')}` : '',
    errorText ? `Error: ${errorText}` : '',
    'Explain what is happening and recommend the safest next action.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function buildCompanionDecisionCopilotDraft(
  decision: CompanionDecisionCopilotInput,
): string {
  const runId = decision.runId ?? decision.runMeta?.runId ?? null;
  const title = compactField(decision.title, 120) ?? decision.id;
  const description = compactField(decision.description, 140);
  const actions = (decision.actions ?? []).map((action) => action.id).filter(Boolean);
  const lines = [
    `Diagnose decision ${decision.id} (${decision.type}): ${title}`,
    runId ? `Run: ${runId}` : '',
    decision.slotId ? `Slot: ${decision.slotId}` : '',
    description ? `Detail: ${description}` : '',
    actions.length > 0 ? `Actions: ${actions.join(', ')}` : '',
    'Explain what happened and recommend which action to take.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function buildCompanionMachineCopilotDraft(machine: MachineHealth): string {
  const providerIssues = failingProviderCli(machine.providerCliHealth).map((entry) => {
    const reason = compactField(entry.confirmedMismatch?.reason ?? entry.reason, 80);
    return `${entry.packageName || entry.root} (${entry.status ?? 'mismatch'}${reason ? `: ${reason}` : ''})`;
  });
  const tcp = machine.system?.tcp;
  const tcpWarning =
    tcp && tcp.severity !== 'ok'
      ? tcp.severity === 'unknown'
        ? `unknown (${compactField(tcp.error, 80) ?? 'unreadable'})`
        : `${tcp.severity}: ${tcp.total} conns (${tcp.established} est, ${tcp.timeWait} tw)`
      : null;
  const sys = machine.system;
  const metrics = sys
    ? `CPU ${sys.cpuPercent}%, MEM ${sys.memoryPercent}%, DSK ${sys.diskPercent}%`
    : null;
  const workerIssue =
    machine.workerCliHealth && !machine.workerCliHealth.ok
      ? (compactField(machine.workerCliHealth.reason, 80) ?? 'unhealthy')
      : null;

  const lines = [
    `Diagnose machine ${machine.machine} (${machine.online ? 'online' : 'offline'}, headroom: ${machine.headroom}).`,
    metrics ? `Metrics: ${metrics}` : '',
    providerIssues.length > 0 ? `Provider CLI: ${providerIssues.join('; ')}` : '',
    workerIssue ? `Worker CLI: ${workerIssue}` : '',
    tcpWarning ? `TCP: ${tcpWarning}` : '',
    'Explain what is causing this warning and recommend safe remediation.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function copilotHandoffRoute(draft: string): CopilotHandoffRoute {
  return {
    pathname: '/(tabs)/copilot' as const,
    params: { draft: capCompanionDraft(draft) },
  };
}
