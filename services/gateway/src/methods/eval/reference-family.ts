import { isSkillOnlyRun, type ResultPackageManifest, type Run } from '@farmslot/protocol';

const refuseSkillOnly = (): never => {
  throw new Error(
    'A skill-only run cannot be an eval reference: no gateway controlled its worker.',
  );
};

/**
 * The runs of a prior run's family that may supply its reference diff and artifacts. Nobody
 * controlled what a skill-only worker read, so it is refused as the source and skipped as a sibling.
 */
export function referenceFamily(run: Run, runs: readonly Run[]): Run[] {
  if (isSkillOnlyRun(run)) refuseSkillOnly();
  const family = runs.filter(
    (candidate) => candidate.familyId === run.familyId && !isSkillOnlyRun(candidate),
  );
  return family.length ? family : [run];
}

/** A result package made from a skill-only run is that run in another form. */
export async function refuseSkillOnlyPackage(
  pkg: Pick<ResultPackageManifest, 'runId' | 'source'>,
  findRun: (runId: string) => Promise<Run | undefined>,
): Promise<void> {
  const source = pkg.source.kind === 'prior-run' ? pkg.source.runId : undefined;
  for (const runId of [pkg.runId, source]) {
    const run = runId === undefined ? undefined : await findRun(runId);
    if (run && isSkillOnlyRun(run)) refuseSkillOnly();
  }
}
