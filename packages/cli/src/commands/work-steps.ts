import {
  invalid,
  isWorkStepStatus,
  type JsonObject,
  MAX_WORK_STEPS,
  refused,
  WORK_STEP_STATUSES,
  type WorkSnapshot,
} from '@farmslot/agent-runtime/observable-work';

import { type FlagFix, usage, wholeNumber, type WorkFieldOptions } from './work-input.js';

// The named steps of a plan, as `farmslot work init --step` and `step --step` report them.

export interface StepOptions {
  step?: string;
  status?: string;
  next?: string;
}

/** Named steps carry the plan, so a call that also counts it is refused, and corrected without. */
export function refusePlanFlags({ done, total, current }: WorkFieldOptions): void {
  if ([done, total, current].every((value) => value === undefined)) return;
  const fix: FlagFix = { '--done': '', '--total': '', '--current': '' };
  throw usage('--step reports the plan by itself; leave out --done, --total and --current', fix);
}

export function assertStepCount(titles: readonly string[]): void {
  if (titles.length > MAX_WORK_STEPS)
    throw usage(`at most ${MAX_WORK_STEPS} steps can be named, got ${titles.length}; count them`, {
      '--step': '',
      '--total': String(titles.length),
    });
}

/** The checklist of a new unit. Running work has begun, so its first step is in progress. */
export function newSteps(
  titles: readonly string[],
  { state, plan, steps }: JsonObject,
): JsonObject {
  if (plan !== undefined || steps !== undefined)
    throw invalid('--step names the whole plan; leave plan and steps out of the JSON fields');
  return {
    steps: titles.map((title, index) => ({
      id: `s${index + 1}`,
      title,
      status: index === 0 && state === 'running' ? 'in_progress' : 'pending',
    })),
  };
}

/** The steps of `current` once the named one has its new status and the next one is started. */
export function stepsAfter({ steps, seq }: WorkSnapshot, options: StepOptions): JsonObject {
  if (!steps)
    throw refused('this unit has no named steps; report its plan with --done', { currentSeq: seq });
  const { status } = options;
  if (options.step === undefined)
    throw usage('--status and --next need --step', { '--step': '<n>' });
  if (!isWorkStepStatus(status))
    throw usage(`--status must be one of ${WORK_STEP_STATUSES.join(', ')}`, {
      '--status': '<status>',
    });
  const index = (value: string, flag: string): number => {
    const number = wholeNumber(value, flag);
    if (number < 1 || number > steps.length)
      throw usage(`${flag} must be from 1 to ${steps.length}, got ${number}`, { [flag]: '<n>' });
    return number - 1;
  };
  const reported = index(options.step, '--step');
  const started = options.next === undefined ? undefined : index(options.next, '--next');
  if (started === reported) throw usage('--next must be another step', { '--next': '<n>' });
  return {
    steps: steps.map((step, position) => ({
      ...step,
      ...(position === reported ? { status } : {}),
      ...(position === started ? { status: 'in_progress' } : {}),
    })),
  };
}
