// Live eval trials, grouped by the experiment that owns them. Operator screens of both apps only.
import { isTerminalRunStatus } from '../contracts/index.js';
import type { RunEngineState } from '../contracts/runs.js';
import { sortEvalRuns } from '../evals/list-sort.js';
import type { EvalSort } from '../surfaces/eval-view-state.js';

import { type EvalRunIdentityView, evalRunIdentityView } from './eval-run-display.js';
import type { EvalFixRounds, RunListRow } from './list-row.js';
import { evalRunDisplay } from './run-title.js';

type StoredExperiment = NonNullable<RunEngineState['evalExperiment']>;

/** The worker fix rounds of a trial that opted in to them; null for one that did not. */
export function evalFixRounds(
  experiment:
    | (Pick<Partial<StoredExperiment>, 'reviewMaxRetries'> & {
        blind?: Partial<NonNullable<StoredExperiment['blind']>>;
      })
    | undefined,
): EvalFixRounds | null {
  const max = experiment?.reviewMaxRetries;
  if (!max) return null;
  const { fixTurn, fixTurnRounds, fixTurnStartedAt } = experiment.blind ?? {};
  if (fixTurn)
    return {
      max,
      used: fixTurn.retryCount ?? (fixTurn.delivered ? 1 : 0),
      state: fixTurn.verdict,
    };
  return {
    max,
    used: fixTurnRounds?.retryCount ?? 0,
    state: fixTurnStartedAt ? 'running' : 'waiting',
  };
}

type EvalListRun = Pick<
  RunListRow,
  | 'project'
  | 'familyId'
  | 'ticketOrPr'
  | 'flowType'
  | 'completionPolicy'
  | 'archivedAt'
  | 'status'
  | 'createdAt'
  | 'engineState'
> &
  Partial<Pick<RunListRow, 'id' | 'completedAt'>>;

/** Reads the count a list row was served with, or the trial record a full run holds. */
export function evalRunFixRounds(run: Pick<EvalListRun, 'engineState'>): EvalFixRounds | null {
  const experiment = run.engineState?.evalExperiment;
  return experiment?.fixRounds ?? evalFixRounds(experiment);
}

export function evalFixRoundsLabel({ max, used, state }: EvalFixRounds): string {
  if (state === 'running') return `Fix round ${Math.min(used + 1, max)}/${max}`;
  if (state === 'pass') return `Passed after ${used}/${max} fix rounds`;
  if (state === 'issues') return `Issues left after ${used}/${max} fix rounds`;
  return `0/${max} fix rounds`;
}

/** Whether a listed run is a trial of an eval experiment. */
export function isEvalTrialRun(run: Pick<EvalListRun, 'archivedAt' | 'engineState'>): boolean {
  return !run.archivedAt && Boolean(run.engineState?.evalExperiment || evalRunDisplay(run));
}

export interface EvalRunGroup<T> {
  key: string;
  /** `trial`: one eval experiment. `held`: a ticket bake-off that waits for promotion. */
  kind: 'trial' | 'held';
  runs: T[];
  active: number;
}

/**
 * Eval trials by experiment, whose trials share a family, and held bake-offs by ticket. Groups with
 * a live run come first. Then groups go by their first run, and runs by date. `trialKey` puts trials
 * together by something else than their experiment.
 */
export function evalRunGroups<T extends EvalListRun>(
  runs: readonly T[],
  sort: EvalSort = 'newest',
  trialKey: (run: T) => string = ({ familyId }) => familyId,
): EvalRunGroup<T>[] {
  const groups = new Map<string, EvalRunGroup<T>>();
  // Groups are made in this order too, so each stands where its first run does.
  for (const run of sortEvalRuns(runs, sort)) {
    if (run.archivedAt) continue;
    const trial = isEvalTrialRun(run);
    if (!trial && run.completionPolicy !== 'hold-for-promotion') continue;
    const kind = trial ? 'trial' : 'held';
    const key = JSON.stringify([
      kind,
      run.project,
      ...(trial ? [trialKey(run)] : [run.familyId, run.ticketOrPr, run.flowType]),
    ]);
    const group = groups.get(key) ?? { key, kind, runs: [], active: 0 };
    group.runs.push(run);
    if (!isTerminalRunStatus(run.status)) group.active++;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.active > 0) - Number(a.active > 0));
}

/** The source every trial of an experiment shares, without the arm that tells one from another. */
export function evalGroupIdentityView(
  run: Parameters<typeof evalRunIdentityView>[0],
): EvalRunIdentityView | null {
  const view = evalRunIdentityView(run);
  return view && { ...view, arm: null, trialLabel: null };
}
