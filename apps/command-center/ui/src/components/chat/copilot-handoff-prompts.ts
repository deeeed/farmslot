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
  /** Defaults to true for legacy diagnostic callers; Ask Co-Pilot handoffs pass false to leave an unsent draft. */
  submit?: boolean;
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

export interface MachineCopilotPromptOptions {
  pressureSeverity?: string | null;
  pressureConcerns?: readonly string[];
}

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

export interface CopilotPanelHost {
  prepareDraft: (prompt: string) => Promise<void> | void;
  submitPrompt: (
    prompt: string,
    context?: Partial<ChatClientContext>,
    intent?: ChatSendIntent,
  ) => Promise<void> | void;
}

const SECRET_KEY_NAMES =
  'api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|session[_-]?id|token|secret|password|passwd|authorization|credential|cookie';

const SECRET_KEY_PATTERN = `(?:[A-Za-z0-9_.-]*[-_.])?(?:${SECRET_KEY_NAMES})\\b`;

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
      `(["']\\b${SECRET_KEY_PATTERN}["']\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s"',}\\]]+)`,
      'gi',
    ),
    replacement: '$1[REDACTED]',
  },
  {
    // Unquoted keys (plain key=value / key: value): redact quoted strings or full non-whitespace
    // values while stopping only before delimiters that introduce another recognized credential key.
    pattern: new RegExp(
      `(\\b${SECRET_KEY_PATTERN}\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|(?:(?![,;&]\\s*["']?\\b${SECRET_KEY_PATTERN}["']?\\s*[:=])[^\\s"'])+)`,
      'gi',
    ),
    replacement: '$1[REDACTED]',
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
  const name = summarizeField(entry.packageName || entry.root, 80) ?? 'provider-cli';
  const status = entry.status ?? (entry.ok ? 'verified' : 'mismatch');
  const expected = summarizeField(entry.expectedVersion, 40) ?? 'unknown';
  const reason = summarizeField(entry.confirmedMismatch?.reason ?? entry.reason, 100);
  return reason
    ? `${name} (${status}, expected ${expected}): ${reason}`
    : `${name} (${status}, expected ${expected})`;
}

function formatTcpWarning(machine: MachineHealth): string | null {
  const tcp = machine.system?.tcp;
  if (!tcp || tcp.severity === 'ok') return null;
  if (tcp.severity === 'unknown') {
    return 'unknown (socket metrics unreadable)';
  }
  const topOwners = tcp.topProcesses
    .slice(0, 3)
    .map((owner) => {
      const command = summarizeField(owner.command, 40) ?? 'process';
      return `${command} pid ${owner.pid}: ${owner.connections}`;
    })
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

export function collectSlotFailingHealthChecks(slot: CopilotSlotPromptInput): string[] {
  const checks: string[] = [];
  if (slot.failingChecks?.length) {
    for (const check of slot.failingChecks) {
      const cleaned = summarizeField(check, 120);
      if (cleaned) checks.push(cleaned);
    }
  }
  const phase = String(slot.phase ?? '');
  const expectActiveProbes =
    (slot.lifecycle === 'busy' || slot.warm === true) &&
    phase !== 'releasing' &&
    phase !== 'cleanup';
  if (slot.health) {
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
      if (!trimmed || trimmed === '-' || trimmed === 'OK' || trimmed === 'LOCAL') continue;
      if (trimmed === 'Wallet') continue;
      if (isProbeFailure(trimmed)) {
        checks.push(`${key}=${trimmed}`);
        continue;
      }
      if (key === 'fixtures' && isIncompleteFixtureRatio(trimmed)) {
        checks.push(`${key}=${trimmed}`);
        continue;
      }
      if (isOffProbe(trimmed) && (key === 'ssh' || expectActiveProbes)) {
        checks.push(`${key}=${trimmed}`);
      }
    }
  }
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

export function isSlotUnhealthy(slot: CopilotSlotPromptInput | undefined): boolean {
  if (!slot) return false;
  return collectSlotFailingHealthChecks(slot).length > 0;
}

export function buildDecisionCopilotPrompt(decision: CopilotDecisionPromptInput): string {
  const runId = decision.runId ?? decision.runMeta?.runId ?? null;
  const title = summarizeField(decision.title, 180) ?? decision.id;
  const actionIds = decision.actions.map((action) => action.id).filter(Boolean);

  const lines = [
    `Diagnose pending decision ${decision.id} (${decision.type}): ${title}`,
    runId ? `Run ID: ${runId}` : '',
    decision.slotId ? `Slot: ${decision.slotId}` : '',
    actionIds.length > 0 ? `Available actions: ${actionIds.join(', ')}` : '',
    'Inspect the current decision and run evidence first, explain what happened, and recommend which action to take (read-only advice; do not resolve the decision for me).',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

export function buildMachineCopilotPrompt(
  machine: MachineHealth,
  options?: MachineCopilotPromptOptions,
): string {
  const providerIssues = failingProviderCliEntries(machine.providerCliHealth).map(
    formatProviderCliIssue,
  );
  const workerUnhealthy = Boolean(machine.workerCliHealth && !machine.workerCliHealth.ok);
  const tcpWarning = formatTcpWarning(machine);
  const sys = machine.system;
  const metrics = sys
    ? `CPU ${sys.cpuPercent}%, MEM ${sys.memoryPercent}% (${sys.memoryUsedGb}/${sys.memoryTotalGb} GB), DSK ${sys.diskPercent}%${sys.thermalPressure && sys.thermalPressure !== 'nominal' ? `, thermal ${sys.thermalPressure}` : ''}`
    : null;
  const pressureSeverity =
    options?.pressureSeverity && options.pressureSeverity !== 'ok'
      ? summarizeField(options.pressureSeverity, 32)
      : null;
  const pressureConcerns = (options?.pressureConcerns ?? [])
    .slice(0, 3)
    .map((concern) => summarizeField(concern, 140))
    .filter((concern): concern is string => Boolean(concern));

  const lines = [
    `Diagnose machine "${machine.machine}" in #fleet.`,
    `Status: ${machine.online ? 'online' : 'offline'}, headroom: ${machine.headroom}`,
    metrics ? `Metrics: ${metrics}` : '',
    pressureSeverity ? `Pressure severity: ${pressureSeverity}` : '',
    pressureConcerns.length > 0 ? `Pressure concerns: ${pressureConcerns.join('; ')}` : '',
    providerIssues.length > 0 ? `Provider CLI health issues: ${providerIssues.join('; ')}` : '',
    workerUnhealthy ? 'Worker CLI health issue: unhealthy' : '',
    tcpWarning ? `TCP warning: ${tcpWarning}` : '',
    'Explain what is causing this machine degradation or warning and recommend safe, read-only-first remediation steps.',
  ].filter(Boolean);

  return capCopilotPrompt(sanitizeCopilotPromptText(lines.join('\n')));
}

export function buildSlotCopilotPrompt(slot: CopilotSlotPromptInput): string {
  const failingChecks = collectSlotFailingHealthChecks(slot);
  const repoBranch = [slot.repo, slot.branch].filter(Boolean).join(' @ ');
  const state = [slot.lifecycle, slot.phase].filter(Boolean).join('/');
  const heldReason = summarizeField(slot.heldReason, 120);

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
  const normalized: CopilotPromptRequestDetail = {
    ...detail,
    submit: detail.submit ?? false,
  };
  return target.dispatchEvent(
    new CustomEvent<CopilotPromptRequestDetail>('copilot-prompt-request', {
      detail: normalized,
      bubbles: true,
      composed: true,
    }),
  );
}

export function deliverCopilotPromptToPanel(
  panel: CopilotPanelHost | null,
  detail: CopilotPromptRequestDetail,
  contextOverride: Partial<ChatClientContext>,
): void {
  if (!panel || !detail.prompt) return;
  if (detail.submit === false) {
    void panel.prepareDraft(detail.prompt);
    return;
  }
  void panel.submitPrompt(detail.prompt, contextOverride, detail.intent ?? 'general');
}
