import {
  type ConfigTemplateOptionsResult,
  type FlowType,
  Methods,
  type NativeApprovalMode,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  type RunCreateParams,
  type SlotClaimManualParams,
  type SlotManualReservation,
  type SlotStatus,
} from '@farmslot/protocol';
import {
  DEFAULT_REVIEW_DISPATCH_CATALOG,
  type ReviewDispatchCatalog,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

export type UnifiedLauncherTarget =
  | { kind: 'slot'; slot: SlotStatus }
  | { kind: 'folder'; executionNodeId: string; cwd: string };

export type UnifiedLauncherMode = 'chat' | 'flow';

export type UnifiedLauncherTransport = 'native' | 'tmux';

export interface UnifiedLauncherFlowOption {
  flowType: FlowType;
  label: string;
  description: string;
  placeholder: string;
  defaultTemplateLabel?: string;
}

export interface UnifiedLauncherGatewayClient {
  request<T>(method: string, params?: unknown): Promise<T>;
}

export type UnifiedLauncherFlowLoader = (project: string) => Promise<ConfigTemplateOptionsResult>;

export type UnifiedLauncherLaunchResult =
  | {
      kind: 'slot-chat';
      slotId: string;
      reservation: SlotManualReservation;
      session?: NativeSessionInfo;
      promptSent: boolean;
    }
  | {
      kind: 'folder-chat';
      session: NativeSessionInfo;
      promptSent: boolean;
    }
  | {
      kind: 'run';
      runId: string;
      flowType: FlowType;
      transport: UnifiedLauncherTransport;
      slotId: string;
    };

export interface UnifiedLauncherRunRequest {
  method: typeof Methods.RUN_CREATE_NATIVE | typeof Methods.RUN_CREATE;
  params: RunCreateParams;
}

export interface LaunchChoiceLike {
  kind: 'workspace' | 'custom';
  slotId: string | null;
  project: string | null;
  executionNodeId: string;
  cwd: string;
}

interface FlowMetadata {
  label: string;
  description: string;
  placeholder: string;
}

export const UNIFIED_LAUNCHER_FLOW_ORDER: readonly FlowType[] = [
  'dev',
  'fix-bug',
  'review-pr',
  'pr-complete',
  'qa',
  'update-branch',
];

const FLOW_METADATA: Record<FlowType, FlowMetadata> = {
  dev: {
    label: 'Dev',
    description: 'Build or iterate on a feature or task in this slot.',
    placeholder: 'Ticket key, task summary, or goal…',
  },
  'fix-bug': {
    label: 'Fix Bug',
    description: 'Investigate and fix a bug or failing check.',
    placeholder: 'Issue key, bug summary, or failing test…',
  },
  'review-pr': {
    label: 'Review PR',
    description: 'Review a pull request and produce structured findings.',
    placeholder: 'PR number or URL (e.g. #123 or owner/repo#123)…',
  },
  'pr-complete': {
    label: 'PR Complete',
    description: 'Address review feedback, CI checks, and ship readiness.',
    placeholder: 'PR number or URL (e.g. #123 or owner/repo#123)…',
  },
  qa: {
    label: 'QA',
    description: 'Run verification steps and capture proof artifacts.',
    placeholder: 'Ticket, PR, or release version to validate…',
  },
  'update-branch': {
    label: 'Update Branch',
    description: 'Sync a pull request branch with its base branch.',
    placeholder: 'PR number or URL (e.g. #123 or owner/repo#123)…',
  },
};

const KNOWN_FLOW_TYPES = new Set<string>(UNIFIED_LAUNCHER_FLOW_ORDER);

function isKnownFlowType(value: string): value is FlowType {
  return KNOWN_FLOW_TYPES.has(value);
}

export function supportsFlowMode(
  target: UnifiedLauncherTarget | undefined,
): target is { kind: 'slot'; slot: SlotStatus } {
  return Boolean(target && target.kind === 'slot' && target.slot.project.trim().length > 0);
}

export function resolveEffectiveLauncherMode(
  target: UnifiedLauncherTarget | undefined,
  requestedMode: UnifiedLauncherMode,
): UnifiedLauncherMode {
  return supportsFlowMode(target) ? requestedMode : 'chat';
}

export function unifiedLauncherTargetKey(target: UnifiedLauncherTarget | undefined): string {
  if (!target) return '';
  if (target.kind === 'slot') return `slot:${target.slot.slot}:${target.slot.project}`;
  return `folder:${target.executionNodeId}:${target.cwd}`;
}

export function extractConfiguredFlows(
  result: ConfigTemplateOptionsResult | undefined,
): UnifiedLauncherFlowOption[] {
  if (!result) return [];
  const defaultTemplateLabels = new Map<FlowType, string>();
  const discovered = new Set<FlowType>();

  for (const option of result.options ?? []) {
    if (!isKnownFlowType(option.flowType)) continue;
    discovered.add(option.flowType);
    if (option.isDefault || !defaultTemplateLabels.has(option.flowType)) {
      defaultTemplateLabels.set(option.flowType, option.label);
    }
  }

  for (const template of result.executionTemplates?.options ?? []) {
    if (template.shadowedBy || !isKnownFlowType(template.flow)) continue;
    discovered.add(template.flow);
    if (!defaultTemplateLabels.has(template.flow) && template.title) {
      defaultTemplateLabels.set(template.flow, template.title);
    }
  }

  return UNIFIED_LAUNCHER_FLOW_ORDER.filter((flowType) => discovered.has(flowType)).map(
    (flowType) => {
      const meta = FLOW_METADATA[flowType];
      const defaultTemplateLabel = defaultTemplateLabels.get(flowType);
      return {
        flowType,
        label: meta.label,
        description: meta.description,
        placeholder: meta.placeholder,
        ...(defaultTemplateLabel ? { defaultTemplateLabel } : {}),
      };
    },
  );
}

export function resolveSelectedFlowType(
  flows: readonly UnifiedLauncherFlowOption[],
  current: FlowType | '',
): FlowType | '' {
  if (current && flows.some((flow) => flow.flowType === current)) return current;
  if (flows.some((flow) => flow.flowType === 'dev')) return 'dev';
  return flows[0]?.flowType ?? '';
}

export function createLauncherExecutionPicker(
  target: UnifiedLauncherTarget | undefined,
  options: {
    defaultRunner?: string;
    defaultModel?: string;
    catalog?: ReviewDispatchCatalog;
  } = {},
): ReviewDispatchViewModel {
  const catalog = options.catalog ?? DEFAULT_REVIEW_DISPATCH_CATALOG;
  const candidateRunner =
    options.defaultRunner ?? (target?.kind === 'slot' ? target.slot.runner : undefined);
  const candidateModel =
    options.defaultModel ?? (target?.kind === 'slot' ? target.slot.model : undefined);
  const knownRunner = Boolean(
    candidateRunner && catalog.runners.some((runner) => runner.id === candidateRunner),
  );
  return new ReviewDispatchViewModel({
    catalog,
    context: {
      allowedActions: ['chat'],
      ...(knownRunner && candidateRunner
        ? {
            defaults: {
              runner: candidateRunner,
              ...(candidateModel ? { model: candidateModel } : {}),
            },
          }
        : {}),
    },
  });
}

export function buildSlotClaimManualParams(input: {
  slot: Pick<SlotStatus, 'slot'>;
  runner?: string;
  model?: string;
  effort?: string;
  sessionName?: string;
  note?: string;
  approvalMode: NativeApprovalMode;
}): SlotClaimManualParams {
  return {
    slotId: input.slot.slot,
    runner: input.runner?.trim() || undefined,
    model: input.model?.trim() || undefined,
    effort: input.effort?.trim() || undefined,
    name: input.sessionName?.trim() || undefined,
    note: input.note?.trim() || undefined,
    approvalMode: input.approvalMode,
  };
}

export function buildFolderSessionCreateParams(input: {
  executionNodeId: string;
  cwd: string;
  runner: string;
  model?: string;
  effort?: string;
  sessionName?: string;
  approvalMode: NativeApprovalMode;
}): NativeSessionCreateParams {
  const trimmedName = input.sessionName?.trim();
  return {
    executionNodeId: input.executionNodeId || 'local',
    cwd: input.cwd.trim(),
    runner: input.runner.trim(),
    model: input.model?.trim() || undefined,
    effort: input.effort?.trim() || undefined,
    mode: 'default',
    approvalMode: input.approvalMode,
    ...(trimmedName ? { name: trimmedName } : {}),
  };
}

export function buildSlotFlowRunRequest(input: {
  slot: Pick<SlotStatus, 'slot' | 'project'>;
  flowType: FlowType;
  ticketOrPr: string;
  taskNote?: string;
  transport: UnifiedLauncherTransport;
  runner?: string;
  model?: string;
  effort?: string;
}): UnifiedLauncherRunRequest {
  const trimmedTicket = input.ticketOrPr.trim();
  const trimmedNote = input.taskNote?.trim();
  const params: RunCreateParams = {
    flowType: input.flowType,
    project: input.slot.project,
    slotId: input.slot.slot,
    ticketOrPr: trimmedTicket,
    transport: input.transport,
    ...(input.flowType === 'dev'
      ? { mode: 'interactive' as const, initialContext: trimmedTicket }
      : {}),
    ...(trimmedNote ? { taskNote: trimmedNote } : {}),
    ...(input.runner?.trim() ? { runner: input.runner.trim() } : {}),
    ...(input.model?.trim() ? { model: input.model.trim() } : {}),
    ...(input.effort?.trim() ? { effort: input.effort.trim() } : {}),
  };
  return {
    method: input.transport === 'native' ? Methods.RUN_CREATE_NATIVE : Methods.RUN_CREATE,
    params,
  };
}

export function canSubmitUnifiedLauncher(input: {
  target?: UnifiedLauncherTarget;
  mode: UnifiedLauncherMode;
  busy: boolean;
  disabled?: boolean;
  prompt: string;
  flowType: FlowType | '';
  flowInput: string;
  runner?: string;
  flowsLoading?: boolean;
}): boolean {
  if (!input.target || input.busy || input.disabled) return false;
  const effectiveMode = resolveEffectiveLauncherMode(input.target, input.mode);
  if (effectiveMode === 'flow') {
    return (
      supportsFlowMode(input.target) &&
      !input.flowsLoading &&
      Boolean(input.flowType) &&
      Boolean(input.flowInput.trim())
    );
  }
  if (input.target.kind === 'folder') {
    return Boolean(input.target.cwd.trim() && input.prompt.trim() && input.runner?.trim());
  }
  return true;
}

export function resolveSlotForLaunchChoice(
  choice: LaunchChoiceLike | undefined,
  slots: readonly SlotStatus[],
): SlotStatus | undefined {
  if (!choice || choice.kind !== 'workspace' || !choice.slotId) return undefined;
  const matched = slots.find((slot) => slot.slot === choice.slotId);
  if (matched) return matched;
  if (!choice.project) return undefined;
  return {
    slot: choice.slotId,
    machine: choice.executionNodeId,
    project: choice.project,
    branch: '',
    enabled: true,
    lifecycle: 'ready',
    phase: null,
    currentRunId: '',
    agent: 'idle',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: 'OK' },
  } as SlotStatus;
}
