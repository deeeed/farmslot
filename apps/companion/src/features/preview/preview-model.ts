import {
  PREVIEW_DECISION,
  type PreviewDecisionOption,
  type PreviewStepStatus,
} from './preview-fixtures';

/** The outcome text for a tapped option, or null while nothing is chosen. */
export function previewDecisionOutcome(choice: PreviewDecisionOption | null): string | null {
  return PREVIEW_DECISION.options.find((option) => option.id === choice)?.outcome ?? null;
}

export function previewProgress(steps: readonly { status: PreviewStepStatus }[]): {
  done: number;
  total: number;
  fraction: number;
} {
  const done = steps.filter((step) => step.status === 'done').length;
  return { done, total: steps.length, fraction: steps.length ? done / steps.length : 0 };
}

export function toggled<T>(open: ReadonlySet<T>, id: T): ReadonlySet<T> {
  const next = new Set(open);
  if (!next.delete(id)) next.add(id);
  return next;
}
