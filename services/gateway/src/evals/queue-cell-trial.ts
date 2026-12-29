// Which recorded trial a queued eval cell stands for.
function normalizedTrialSuffix(trialId: string): string {
  return trialId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 40);
}

export function runMatchesEvalQueueCell(
  runTrialId: string | undefined,
  cellTrialId: string,
): boolean {
  // evalTrialStart normalizes an explicit UI cell trial id into a stable
  // trialIdFor(...) suffix. Reconcile the persisted queue through that suffix
  // so a gateway restart does not relaunch an already-created eval run.
  if (!runTrialId) return false;
  if (runTrialId === cellTrialId) return true;
  const suffix = normalizedTrialSuffix(cellTrialId);
  return Boolean(suffix) && runTrialId.endsWith(`-${suffix}`);
}
