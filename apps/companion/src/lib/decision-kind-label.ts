export function labelForKind(kind: string): string {
  const labels: Record<string, string> = {
    ready: 'Ready gate',
    review: 'Review gate',
    'no-change': 'No-change gate',
    retrospective: 'Retrospective',
    collision: 'Task collision',
    slot_picker: 'Slot picker',
    branch_affinity_nudge: 'Branch nudge',
    improvement: 'Improvement',
    'result-decision': 'Needs decision',
  };
  return labels[kind] ?? kind.replace(/[_-]/g, ' ');
}

/** Kinds whose decision, once opened, moves on to its run's gate workspace. */
const RUN_GATE_KINDS: ReadonlySet<string> = new Set([
  'ready',
  'review',
  'no-change',
  'retrospective',
]);

export function opensRunGate(runId: string | null | undefined, kind: string | undefined): boolean {
  return Boolean(runId && kind && RUN_GATE_KINDS.has(kind));
}
