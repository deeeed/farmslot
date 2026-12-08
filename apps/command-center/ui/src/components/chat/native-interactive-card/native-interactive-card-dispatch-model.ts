import type {
  FlowType,
  InteractiveDispatchSelection,
  RunCreateParams,
  WorkerTransport,
} from '@farmslot/protocol';
import { defaultModelForRunner, type ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { SleekPickerOption } from '../../shared/sleek-picker-model.js';

import type { DispatchCardEvaluation } from './native-interactive-card-types.js';

export {
  buildFullDispatchHash,
  buildMachineOptions,
  buildProjectOptions,
  buildSlotOptions,
  shouldClearSlotForMachine,
  shouldClearSlotForProject,
} from './native-interactive-card-dispatch-fleet.js';

export const KNOWN_FLOW_TYPES: readonly FlowType[] = [
  'fix-bug',
  'review-pr',
  'dev',
  'qa',
  'pr-complete',
  'update-branch',
];

export const FLOW_LABELS: Record<FlowType, string> = {
  'fix-bug': 'Fix bug',
  'review-pr': 'Review PR',
  dev: 'Dev',
  qa: 'QA',
  'pr-complete': 'PR complete',
  'update-branch': 'Update branch',
};

export function isKnownFlowType(value: string | undefined): value is FlowType {
  return Boolean(value && (KNOWN_FLOW_TYPES as readonly string[]).includes(value));
}

interface NormalizedDispatchInput {
  project: string;
  task: string;
  flowType: FlowType;
  runner?: string;
  model?: string;
  slot?: string;
  machine?: string;
  sharedOptional: Pick<
    RunCreateParams,
    'effort' | 'transport' | 'executionTemplateId' | 'qaProfileId'
  >;
}

function evaluateReviewPrDispatch(input: NormalizedDispatchInput): DispatchCardEvaluation {
  if (input.slot) {
    return {
      ok: false,
      reason:
        'Review PR direct dispatch targets a machine, not a slot — clear Slot or use Confirm in chat.',
    };
  }
  if (!input.machine) {
    return {
      ok: false,
      reason: 'Specify a Machine for Review PR direct dispatch, or use Confirm in chat.',
    };
  }
  if (!input.runner || !input.model) {
    return {
      ok: false,
      reason: 'Select an explicit Runner and Model for Review PR direct dispatch.',
    };
  }
  return {
    ok: true,
    params: {
      flowType: input.flowType,
      project: input.project,
      ticketOrPr: input.task,
      runner: input.runner,
      model: input.model,
      ...input.sharedOptional,
      reviewWorkspaceTarget: { machine: input.machine },
    },
  };
}

function evaluateStandardFlowDispatch(input: NormalizedDispatchInput): DispatchCardEvaluation {
  if (input.machine) {
    return {
      ok: false,
      reason:
        'Machine-only targeting is not supported for this flow on direct dispatch — clear Machine (use Slot) or use Confirm in chat.',
    };
  }
  return {
    ok: true,
    params: {
      flowType: input.flowType,
      project: input.project,
      ticketOrPr: input.task,
      ...(input.runner ? { runner: input.runner } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...input.sharedOptional,
      ...(input.slot ? { slotId: input.slot } : {}),
    },
  };
}

function buildSharedOptionalRunParams(
  selection: InteractiveDispatchSelection,
): Pick<RunCreateParams, 'effort' | 'transport' | 'executionTemplateId' | 'qaProfileId'> {
  const effort = selection.effort?.trim() || undefined;
  const transport: WorkerTransport | undefined =
    selection.transport === 'native' || selection.transport === 'tmux'
      ? selection.transport
      : undefined;
  const executionTemplateId = selection.executionTemplateId?.trim() || undefined;
  const qaProfileId = selection.qaProfileId?.trim() || undefined;
  return {
    ...(effort ? { effort } : {}),
    ...(transport ? { transport } : {}),
    ...(executionTemplateId ? { executionTemplateId } : {}),
    ...(qaProfileId ? { qaProfileId } : {}),
  };
}

/**
 * Evaluate whether a dispatch card's current settings can be executed directly via `run.create`
 * without silently dropping any operator-specified placement or flow field.
 */
export function evaluateDispatchCardRunCreate(
  selection: InteractiveDispatchSelection,
): DispatchCardEvaluation {
  const project = selection.project?.trim();
  const task = selection.task?.trim();
  if (!project || !task) {
    return { ok: false, reason: 'Project and Task are required to dispatch directly.' };
  }

  const rawFlow = selection.flow?.trim();
  if (!rawFlow || !isKnownFlowType(rawFlow)) {
    return {
      ok: false,
      reason: 'Select a supported flow to dispatch directly, or use Confirm in chat.',
    };
  }

  const sharedOptional = buildSharedOptionalRunParams(selection);
  if (sharedOptional.qaProfileId && rawFlow !== 'qa') {
    return {
      ok: false,
      reason: 'QA profile is only supported for the QA flow — select QA or use Confirm in chat.',
    };
  }

  const normalized: NormalizedDispatchInput = {
    project,
    task,
    flowType: rawFlow,
    runner: selection.runner?.trim() || undefined,
    model: selection.model?.trim() || undefined,
    slot: selection.slot?.trim() || undefined,
    machine: selection.machine?.trim() || undefined,
    sharedOptional,
  };

  return rawFlow === 'review-pr'
    ? evaluateReviewPrDispatch(normalized)
    : evaluateStandardFlowDispatch(normalized);
}

export function buildDispatchCardRunCreateParams(
  selection: InteractiveDispatchSelection,
): RunCreateParams | null {
  const evaluated = evaluateDispatchCardRunCreate(selection);
  return evaluated.ok ? evaluated.params : null;
}

export function buildFlowOptions(currentFlow: string): SleekPickerOption[] {
  const options: SleekPickerOption[] = [
    { value: '', label: 'Select flow…' },
    ...KNOWN_FLOW_TYPES.map((flow) => ({
      value: flow,
      label: FLOW_LABELS[flow],
      subtitle: flow,
    })),
  ];
  const trimmed = currentFlow.trim();
  if (trimmed && !isKnownFlowType(trimmed)) {
    options.push({ value: trimmed, label: trimmed, badge: 'Custom' });
  }
  return options;
}

export interface DispatchFormFields {
  project: string;
  task: string;
  flow: string;
  machine: string;
  targetSlot: string;
  transport?: WorkerTransport | '';
  executionTemplateId?: string;
  qaProfileId?: string;
  dispatchPicker?: ReviewDispatchViewModel;
}

export function buildDispatchSelection(fields: DispatchFormFields): InteractiveDispatchSelection {
  const picker = fields.dispatchPicker;
  const selection = picker?.selection;
  const runner = selection?.runner;
  const model =
    selection?.model ??
    (runner && picker ? defaultModelForRunner(runner, picker.catalog) : undefined) ??
    undefined;
  const effort = selection?.effort ?? undefined;
  const transport =
    fields.transport === 'native' || fields.transport === 'tmux' ? fields.transport : undefined;
  const executionTemplateId = fields.executionTemplateId?.trim() || undefined;
  const qaProfileId = fields.qaProfileId?.trim() || undefined;
  return {
    ...(fields.project.trim() ? { project: fields.project.trim() } : {}),
    ...(fields.task.trim() ? { task: fields.task.trim() } : {}),
    ...(fields.flow.trim() ? { flow: fields.flow.trim() } : {}),
    ...(fields.machine.trim() ? { machine: fields.machine.trim() } : {}),
    ...(fields.targetSlot.trim() ? { slot: fields.targetSlot.trim() } : {}),
    ...(transport ? { transport } : {}),
    ...(executionTemplateId ? { executionTemplateId } : {}),
    ...(qaProfileId ? { qaProfileId } : {}),
    ...(runner ? { runner } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
