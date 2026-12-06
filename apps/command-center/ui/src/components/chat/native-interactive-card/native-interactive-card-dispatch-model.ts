import type { FlowType, InteractiveDispatchSelection, RunCreateParams } from '@farmslot/protocol';
import { defaultModelForRunner, type ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import type { SleekPickerOption } from '../../shared/sleek-picker-model.js';

import type { DispatchCardEvaluation } from './native-interactive-card-types.js';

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
  const flowType: FlowType = rawFlow;
  const runner = selection.runner?.trim() || undefined;
  const model = selection.model?.trim() || undefined;
  const effort = selection.effort?.trim() || undefined;
  const slot = selection.slot?.trim() || undefined;
  const machine = selection.machine?.trim() || undefined;

  if (flowType === 'review-pr') {
    if (slot) {
      return {
        ok: false,
        reason:
          'Review PR direct dispatch targets a machine, not a slot — clear Slot or use Confirm in chat.',
      };
    }
    if (!machine) {
      return {
        ok: false,
        reason: 'Specify a Machine for Review PR direct dispatch, or use Confirm in chat.',
      };
    }
    if (!runner || !model) {
      return {
        ok: false,
        reason: 'Select an explicit Runner and Model for Review PR direct dispatch.',
      };
    }
    return {
      ok: true,
      params: {
        flowType,
        project,
        ticketOrPr: task,
        runner,
        model,
        ...(effort ? { effort } : {}),
        reviewWorkspaceTarget: { machine },
      },
    };
  }

  if (machine) {
    return {
      ok: false,
      reason:
        'Machine-only targeting is not supported for this flow on direct dispatch — clear Machine (use Slot) or use Confirm in chat.',
    };
  }

  return {
    ok: true,
    params: {
      flowType,
      project,
      ticketOrPr: task,
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(slot ? { slotId: slot } : {}),
    },
  };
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
  return {
    ...(fields.project.trim() ? { project: fields.project.trim() } : {}),
    ...(fields.task.trim() ? { task: fields.task.trim() } : {}),
    ...(fields.flow.trim() ? { flow: fields.flow.trim() } : {}),
    ...(fields.machine.trim() ? { machine: fields.machine.trim() } : {}),
    ...(fields.targetSlot.trim() ? { slot: fields.targetSlot.trim() } : {}),
    ...(runner ? { runner } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}
