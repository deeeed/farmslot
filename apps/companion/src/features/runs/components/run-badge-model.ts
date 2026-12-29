import {
  evalTrialKind,
  isEvalCandidateRun,
  type QueueItem,
  reasoningEffortLabel,
  type RunListRow,
} from '@farmslot/protocol';
import { evalCandidateColor, evalCandidateLabel } from '@farmslot/theme';

import { queueItemPlacementLock } from '../../planning/queue-item-edit-model';

/** The model's own name: `accounts/acme/models/deepseek-v4p1-flash` reads `deepseek-v4p1-flash`. */
export function modelDisplayName(model: string | null | undefined): string {
  const name = model?.trim() ?? '';
  return name.split('/').filter(Boolean).at(-1) ?? '';
}

export interface EngineBadgeView {
  runner: string;
  /** Runner and short model name, e.g. `pi · deepseek-v4p1-flash`. */
  text: string;
  /** Empty when the effort is the default one. */
  effort: string;
  /** Runner and the full model id, for a screen reader. */
  label: string;
}

/** Null when neither a runner nor a model is known. */
export function engineBadgeView(engine: {
  runner?: string | null;
  model?: string | null;
  effort?: string | null;
}): EngineBadgeView | null {
  const runner = engine.runner?.trim() ?? '';
  const model = modelDisplayName(engine.model);
  if (!runner && !model) return null;
  const effort = reasoningEffortLabel(engine.effort);
  return {
    runner,
    text: [runner, model].filter(Boolean).join(' · '),
    effort: effort === 'default' ? '' : effort,
    label: [runner, engine.model?.trim()].filter(Boolean).join(' '),
  };
}

/** A run's runner and model: its metrics, then what its slot step chose before it had any. */
export function runCardEngine(run: Pick<RunListRow, 'metrics' | 'steps'>): {
  runner: string | null;
  model: string | null;
} {
  const chosen = run.steps.find((step) => step.name === 'find-slot')?.outputs;
  const pick = (key: 'runner' | 'model'): string | null => {
    const fallback = chosen?.[key];
    return (
      run.metrics?.[key]?.trim() || (typeof fallback === 'string' ? fallback.trim() : '') || null
    );
  };
  return { runner: pick('runner'), model: pick('model') };
}

/** The flow badge of an eval candidate, as Command Center shows it; null for any other run. */
export function evalCandidateBadge(
  run: Pick<RunListRow, 'flowType' | 'lane' | 'ticketOrPr' | 'engineState'>,
): { text: string; color: string; label: string } | null {
  if (!isEvalCandidateRun(run)) return null;
  const kind = evalTrialKind(run);
  return {
    text: evalCandidateLabel(run.flowType, kind),
    color: evalCandidateColor(run.flowType, kind),
    label: `Eval ${kind ?? run.flowType}`,
  };
}

/** The short name of the place `queueItemPlacementLock` explains. */
function offSlotPlace(item: QueueItem): string {
  if (item.reviewWorkspaceTarget) return item.reviewWorkspaceTarget.machine;
  if (item.kind === 'restore' || item.queueKind === 'restore') return 'Own machine';
  const staticReview = item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live';
  return staticReview ? 'Review machine' : 'Set by PR automation';
}

/** Where a queued item runs: off slots, on its preferred or allowed slots, or on any slot. */
export function queueSlotChip(item: QueueItem): { text: string; label: string } {
  const lock = queueItemPlacementLock(item);
  if (lock) return { text: offSlotPlace(item), label: lock };
  const allowed = item.allowedSlots ?? [];
  if (item.slotId) return { text: item.slotId, label: `Slot ${item.slotId}` };
  if (allowed.length === 0) return { text: 'Any slot', label: 'Any eligible slot' };
  if (allowed.length === 1) return { text: allowed[0], label: `Slot ${allowed[0]}` };
  return { text: `${allowed.length} slots`, label: `Allowed slots ${allowed.join(', ')}` };
}
