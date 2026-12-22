import { invalid, refused } from './errors.js';
import type { JsonObject } from './json.js';
import type { WorkSnapshot, WorkStep } from './schema.js';

// Observable Work Spec v1 §2.6: what a named step keeps besides its status.

/** When each status began and ended. A time the caller names itself is kept. */
export function stampSteps(
  steps: readonly WorkStep[],
  previous: readonly WorkStep[] | undefined,
  at: number,
): WorkStep[] {
  const before = new Map(previous?.map((step) => [step.id, step]));
  const now = new Date(at).toISOString();
  return steps.map(({ startedAt, finishedAt, ...step }) => {
    const was = before.get(step.id);
    const moved = previous !== undefined && was?.status !== step.status;
    const started = step.status === 'in_progress' && (moved || previous === undefined);
    const finished = moved && !['pending', 'in_progress'].includes(step.status);
    // A value equal to the previous one is only being carried along.
    const given = (value: string | undefined, old: string | undefined) =>
      value === old ? undefined : value;
    const start =
      given(startedAt, was?.startedAt) ??
      (started ? now : step.status === 'pending' ? undefined : was?.startedAt);
    const end =
      given(finishedAt, was?.finishedAt) ??
      (finished
        ? now
        : ['pending', 'in_progress'].includes(step.status)
          ? undefined
          : was?.finishedAt);
    return {
      ...step,
      ...(start === undefined ? {} : { startedAt: start }),
      ...(end === undefined ? {} : { finishedAt: end }),
    };
  });
}

/** Optional context a write leaves behind: a note, and what backs a step up. */
export interface WorkDetail {
  /** The named step it belongs to, from 0. Default: the step in progress. */
  step?: number;
  note?: string;
  evidence?: readonly string[];
  files?: readonly string[];
}

const appended = (kept: readonly string[] = [], added: readonly string[] = []) => [
  ...new Set([...kept, ...added]),
];

/** The fields `detail` changes. The note is the unit's status line, and a named step's own too. */
export function detailFields(
  { seq, steps }: Pick<WorkSnapshot, 'seq' | 'steps'>,
  detail: WorkDetail,
): JsonObject {
  const { step: named, note, evidence, files } = detail;
  const unit: JsonObject = note === undefined ? {} : { note };
  const attaches = Boolean(evidence?.length || files?.length);
  if (named === undefined && !attaches) return unit;
  if (!steps)
    throw refused('this unit has no named steps to keep notes, evidence or files on', {
      currentSeq: seq,
    });
  const target = named ?? steps.findIndex(({ status }) => status === 'in_progress');
  if (!steps[target])
    throw invalid(
      named === undefined
        ? 'no step is in progress; name the step the evidence or files belong to'
        : `there is no step ${target + 1}; the unit has ${steps.length}`,
    );
  return {
    ...unit,
    steps: steps.map((step, index): JsonObject => {
      if (index !== target) return { ...step };
      const lines = appended(step.evidence, evidence);
      const paths = appended(step.files, files);
      return {
        ...step,
        ...(note === undefined ? {} : { note }),
        ...(lines.length ? { evidence: lines } : {}),
        ...(paths.length ? { files: paths } : {}),
      };
    }),
  };
}
