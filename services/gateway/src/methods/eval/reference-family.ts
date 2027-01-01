import { isSkillOnlyRun, type Run } from '@farmslot/protocol';

/**
 * The runs of a prior run's family that may supply its reference diff and artifacts. Nobody
 * controlled what a skill-only worker read, so it is refused as the source and skipped as a sibling.
 */
export function referenceFamily(run: Run, runs: readonly Run[]): Run[] {
  if (isSkillOnlyRun(run))
    throw new Error(
      'A skill-only run cannot be an eval reference: no gateway controlled its worker.',
    );
  const family = runs.filter(
    (candidate) => candidate.familyId === run.familyId && !isSkillOnlyRun(candidate),
  );
  return family.length ? family : [run];
}
