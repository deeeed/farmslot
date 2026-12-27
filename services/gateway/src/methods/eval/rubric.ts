// The rubric an experiment is frozen with when its caller names none.
import type { EvalExperimentCreateParams, EvalRubricManifest } from '@farmslot/protocol';

export const DEFAULT_RUBRIC_ID = 'eval-default';
export const DEFAULT_RUBRIC_VERSION = '1';

export function defaultRubric(
  taskProfile: EvalExperimentCreateParams['taskProfile'],
  rubricId = DEFAULT_RUBRIC_ID,
  rubricVersion = DEFAULT_RUBRIC_VERSION,
): EvalRubricManifest {
  return {
    taskProfile,
    rubricId,
    rubricVersion,
    requiredEvidence: [
      { id: 'diff', label: 'Local diff captured', state: 'missing' as const },
      { id: 'report', label: 'Worker report captured', state: 'missing' as const },
      {
        id: 'visuals',
        label: 'Visual evidence captured when applicable',
        state: 'missing' as const,
      },
      // A review leaves a report and findings only.
    ].filter(({ id }) => taskProfile !== 'review' || id === 'report'),
  };
}
