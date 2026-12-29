import {
  type QueueItem,
  reasoningEffortLabel,
  type RunListRow,
  runnerModelEffortParts,
} from '@farmslot/protocol';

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
  /** Everything in full, for a screen reader. */
  label: string;
}

/** Null when neither a runner nor a model is known. `effort` undefined: the screen shows none. */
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
    label:
      engine.effort === undefined
        ? [runner, engine.model?.trim()].filter(Boolean).join(' ')
        : runnerModelEffortParts(runner, engine.model, engine.effort).join(' '),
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

/** Where a queued item may run: its preferred slot, its allowed slots, or any slot. */
export function queueSlotChip(item: Pick<QueueItem, 'slotId' | 'allowedSlots'>): {
  text: string;
  label: string;
} {
  const allowed = item.allowedSlots ?? [];
  if (item.slotId) return { text: item.slotId, label: `Slot ${item.slotId}` };
  if (allowed.length === 0) return { text: 'Any slot', label: 'Any eligible slot' };
  if (allowed.length === 1) return { text: allowed[0], label: `Slot ${allowed[0]}` };
  return { text: `${allowed.length} slots`, label: `Allowed slots ${allowed.join(', ')}` };
}
