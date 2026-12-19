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
