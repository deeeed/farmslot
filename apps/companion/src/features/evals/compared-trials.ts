const MAX_COMPARED = 2;

/** Adds or drops a trial of the comparison; a third one replaces the oldest. */
export function toggleComparedTrial(selected: readonly string[], runId: string): string[] {
  return selected.includes(runId)
    ? selected.filter((id) => id !== runId)
    : [...selected, runId].slice(-MAX_COMPARED);
}
