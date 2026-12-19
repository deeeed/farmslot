import {
  type DecisionAction,
  machineDiskAlertText,
  machineDiskStatus,
  type MachineHealth,
  type PendingDecision,
  type ProviderCliHealth,
  type Run,
  type RunDecision,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

export const MAX_COMPANION_COPILOT_DRAFT_LENGTH = 600;
const MAX_QUEUED_HANDOFFS = 16;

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
  resolvedAt?: string | null;
  resolvedAction?: string | null;
}

export interface CopilotHandoffRoute {
  pathname: '/(tabs)/copilot';
  params: { handoffId: string };
}

export interface CompanionWorkspaceIdentity {
  profileId?: string | null;
  activeProfileId?: string | null;
  gatewayUrl?: string | null;
  principalId?: string | null;
  authorityEpoch?: number | string | null;
}

export interface FleetMachineSection {
  title: string;
  data: SlotStatus[];
  machineHealth?: MachineHealth;
}

const SECRET_KEY_NAMES =
  'api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?id|token|secret|password|passwd|authorization|credential|cookie';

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
    // Quoted keys (JSON/object literals): redact quoted strings or JSON primitive values.
    pattern: new RegExp(
      `(["']\\b(?:[A-Za-z0-9_.-]*[-_.])?(?:${SECRET_KEY_NAMES})\\b["']\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s"',}\\]]+)`,
      'gi',
    ),
    replacement: '$1[REDACTED]',
  },
  {
    // Unquoted keys (plain key=value / key: value): redact quoted strings or full non-whitespace
    // values while stopping only before delimiters that introduce another recognized credential key.
    pattern: new RegExp(
      `(\\b(?:[A-Za-z0-9_.-]*[-_.])?(?:${SECRET_KEY_NAMES})\\b\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|(?:(?![,;&]\\s*["']?\\b(?:[A-Za-z0-9_.-]*[-_.])?(?:${SECRET_KEY_NAMES})\\b["']?\\s*[:=])[^\\s"'])+)`,
      'gi',
    ),
    replacement: '$1[REDACTED]',
  },
];

interface QueuedHandoffEntry {
  workspaceKey: string;
  authorityEpoch?: string;
  draft: string;
}

const pendingHandoffs = new Map<string, QueuedHandoffEntry>();
let nextHandoffSeq = 1;

function authorityEpochFromWorkspaceKey(workspaceKey: string): string | undefined {
  if (!workspaceKey) return undefined;
  try {
    const parsed: unknown = JSON.parse(workspaceKey);
    if (Array.isArray(parsed) && parsed.length >= 4 && parsed[3] !== '' && parsed[3] != null) {
      return String(parsed[3]);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function companionCopilotWorkspaceKey(identity: CompanionWorkspaceIdentity): string {
  return JSON.stringify([
    identity.profileId ?? identity.activeProfileId ?? '',
    identity.gatewayUrl ?? '',
    identity.principalId ?? '',
    identity.authorityEpoch ?? '',
  ]);
}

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
  return (machineDiskStatus(machine)?.level ?? 'ok') !== 'ok';
}

export function buildFleetMachineSections(
  slots: readonly SlotStatus[],
  machines: readonly MachineHealth[] | undefined,
  hasFilters: boolean,
): FleetMachineSection[] {
  const healthByName = new Map(
    (machines ?? []).map((machine) => [machine.machine, machine] as const),
  );
  const grouped = new Map<string, SlotStatus[]>();
  for (const slot of slots) {
    const machine = slot.machine || 'unknown';
    const list = grouped.get(machine);
    if (list) list.push(slot);
    else grouped.set(machine, [slot]);
  }
  if (!hasFilters) {
    for (const machine of machines ?? []) {
      if (!grouped.has(machine.machine) && isCompanionMachineUnhealthy(machine)) {
        grouped.set(machine.machine, []);
      }
    }
  }
  return Array.from(grouped.entries()).map(([title, data]) => ({
    title,
    data,
    machineHealth: healthByName.get(title),
  }));
}

export function buildCompanionRunCopilotDraft(run: CompanionRunCopilotInput): string {
  const failedSteps = run.steps
    .filter((step) => step.status === 'failed')
    .map((step) => step.name)
    .slice(0, 4);
  const summaryText = compactField(run.summary, 100);
  const lines = [
    `Inspect run ${run.id} (${run.flowType}, status: ${run.status}) for ${run.ticketOrPr}.`,
    run.slotId ? `Slot: ${run.slotId}` : '',
    summaryText ? `Summary: ${summaryText}` : '',
    failedSteps.length > 0 ? `Failed steps: ${failedSteps.join(', ')}` : '',
    run.error ? 'Run reported an error; inspect gateway run details before proposing fixes.' : '',
    'Explain what is happening and recommend the safest next action.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function buildCompanionDecisionCopilotDraft(
  decision: CompanionDecisionCopilotInput,
): string {
  const runId = decision.runId ?? decision.runMeta?.runId ?? null;
  const title = compactField(decision.title, 120) ?? decision.id;
  const resolved = Boolean(decision.resolvedAt || decision.resolvedAction);
  const actions = (decision.actions ?? []).map((action) => action.id).filter(Boolean);

  if (resolved) {
    const lines = [
      `Review resolved decision ${decision.id} (${decision.type}): ${title}`,
      runId ? `Run: ${runId}` : '',
      decision.slotId ? `Slot: ${decision.slotId}` : '',
      decision.resolvedAction ? `Resolved action: ${decision.resolvedAction}` : '',
      'Explain what happened and review the recorded outcome.',
    ].filter(Boolean);
    return capCompanionDraft(lines.join('\n'));
  }

  const lines = [
    `Diagnose pending decision ${decision.id} (${decision.type}): ${title}`,
    runId ? `Run: ${runId}` : '',
    decision.slotId ? `Slot: ${decision.slotId}` : '',
    actions.length > 0 ? `Actions: ${actions.join(', ')}` : '',
    'Explain what happened and recommend which action to take.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function buildCompanionMachineCopilotDraft(machine: MachineHealth): string {
  const providerIssues = failingProviderCli(machine.providerCliHealth).map((entry) => {
    const name = compactField(entry.packageName || entry.root, 60) ?? 'provider-cli';
    const expected = compactField(entry.expectedVersion, 32) ?? 'unknown';
    const reason = compactField(entry.confirmedMismatch?.reason ?? entry.reason, 70);
    return `${name} (${entry.status ?? 'mismatch'}, expected ${expected}${reason ? `: ${reason}` : ''})`;
  });
  const tcp = machine.system?.tcp;
  const tcpWarning =
    tcp && tcp.severity !== 'ok'
      ? tcp.severity === 'unknown'
        ? 'unknown (socket metrics unreadable)'
        : `${tcp.severity}: ${tcp.total} conns (${tcp.established} est, ${tcp.timeWait} tw)`
      : null;
  const sys = machine.system;
  const metrics = sys
    ? `CPU ${sys.cpuPercent}%, MEM ${sys.memoryPercent}%, DSK ${sys.diskPercent}%`
    : null;
  const workerUnhealthy = Boolean(machine.workerCliHealth && !machine.workerCliHealth.ok);

  const lines = [
    `Diagnose machine ${machine.machine} (${machine.online ? 'online' : 'offline'}, headroom: ${machine.headroom}).`,
    metrics ? `Metrics: ${metrics}` : '',
    providerIssues.length > 0 ? `Provider CLI: ${providerIssues.join('; ')}` : '',
    workerUnhealthy ? 'Worker CLI: unhealthy' : '',
    tcpWarning ? `TCP: ${tcpWarning}` : '',
    machineDiskAlertText(machine) ?? '',
    'Explain what is causing this warning and recommend safe remediation.',
  ].filter(Boolean);

  return capCompanionDraft(lines.join('\n'));
}

export function queueCompanionCopilotDraft(
  workspaceKey: string | null | undefined,
  draft: string,
  maxLength = MAX_COMPANION_COPILOT_DRAFT_LENGTH,
): string {
  const id = `ch-${nextHandoffSeq++}-${Math.random().toString(36).slice(2, 8)}`;
  const normalizedWorkspaceKey = workspaceKey ?? '';
  pendingHandoffs.set(id, {
    workspaceKey: normalizedWorkspaceKey,
    authorityEpoch: authorityEpochFromWorkspaceKey(normalizedWorkspaceKey),
    draft: capCompanionDraft(draft, maxLength),
  });
  while (pendingHandoffs.size > MAX_QUEUED_HANDOFFS) {
    const oldest = pendingHandoffs.keys().next().value;
    if (oldest === undefined) break;
    pendingHandoffs.delete(oldest);
  }
  return id;
}

export function peekCompanionCopilotDraft(
  handoffId: string | null | undefined,
  workspaceKey: string | null | undefined,
): string | undefined {
  if (!handoffId) return undefined;
  const entry = pendingHandoffs.get(handoffId);
  if (!entry || entry.workspaceKey !== (workspaceKey ?? '')) return undefined;
  return entry.draft;
}

export function consumeCompanionCopilotDraft(
  handoffId: string | null | undefined,
  workspaceKey: string | null | undefined,
): string | undefined {
  const draft = peekCompanionCopilotDraft(handoffId, workspaceKey);
  if (draft !== undefined && handoffId) pendingHandoffs.delete(handoffId);
  return draft;
}

export function clearCompanionCopilotDrafts(): void {
  pendingHandoffs.clear();
}

/**
 * Drops queued handoffs belonging to any other authority epoch while preserving entries queued
 * for `currentAuthorityEpoch` (e.g., queued right before the Co-Pilot tab first mounts).
 */
export function pruneCompanionCopilotDraftsForAuthority(
  currentAuthorityEpoch: number | string,
): void {
  const expected = String(currentAuthorityEpoch);
  for (const [id, entry] of pendingHandoffs.entries()) {
    if (entry.authorityEpoch !== undefined && entry.authorityEpoch !== expected) {
      pendingHandoffs.delete(id);
    }
  }
}

export function copilotHandoffRoute(
  draft: string,
  workspaceKey?: string | null,
  maxLength = MAX_COMPANION_COPILOT_DRAFT_LENGTH,
): CopilotHandoffRoute {
  const handoffId = queueCompanionCopilotDraft(workspaceKey, draft, maxLength);
  return {
    pathname: '/(tabs)/copilot' as const,
    params: { handoffId },
  };
}
