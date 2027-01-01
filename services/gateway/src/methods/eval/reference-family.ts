import { isSkillOnlyRun, type ResultPackageManifest, type Run } from '@farmslot/protocol';

import { isSkillOnlyPackage } from '../../evals/trial-comparison-eligibility.js';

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
  if (await isSkillOnlyPackage(pkg, findRun)) refuseSkillOnly();
}
