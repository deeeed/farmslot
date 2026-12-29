// Scorecards of the eval trials this gateway ran itself, read from its run list. Imported benchmark
// records have their own rollup in `bench-rollup.ts`: those are judged against an original.
import { isTerminalRunStatus } from '../contracts/index.js';
import { evalRunFixRounds, isEvalTrialRun } from '../runs/eval-run-groups.js';
import type { RunListRow } from '../runs/list-row.js';
import { evalRunDisplay } from '../runs/run-title.js';

export type EvalLiveRun = Pick<
  RunListRow,
  | 'id'
  | 'project'
  | 'familyId'
  | 'ticketOrPr'
  | 'flowType'
  | 'completionPolicy'
  | 'archivedAt'
  | 'status'
  | 'createdAt'
  | 'engineState'
  | 'metrics'
  | 'variant'
  | 'slotId'
  | 'summary'
  | 'prNumber'
  | 'harnessProfile'
  | 'requestedHarnessProfile'
>;

/** `none`: a no-recipe baseline. `with`: named libraries, or the ones its domain sets. */
export type EvalArmMode = 'none' | 'with';

export const EVAL_ARM_MODE_LABELS: Record<EvalArmMode, string> = {
  none: 'No recipes',
  with: 'With recipes',
};

/** Null for a run that is not a trial, and for one whose record does not say. */
export function evalRunArmMode(run: Pick<EvalLiveRun, 'engineState'>): EvalArmMode | null {
  const display = evalRunDisplay(run);
  if (!display) return null;
  if (display.noRecipes) return 'none';
  // A review trial gets no recipe harness unless it named libraries.
  return display.reviewRange && !display.armLibraries.length ? null : 'with';
}

export type EvalRunOutcome = 'active' | 'done' | 'failed';

/** A cancelled run counts as failed: neither has a result. */
export function evalRunOutcome({ status }: Pick<EvalLiveRun, 'status'>): EvalRunOutcome {
  if (!isTerminalRunStatus(status)) return 'active';
  return status === 'done' ? 'done' : 'failed';
}

/** The task profile of a trial. A review case runs in the dev flow, and a proof case in the QA flow. */
export function evalRunProfile(run: Pick<EvalLiveRun, 'flowType' | 'engineState'>): string {
  if (evalRunDisplay(run)?.reviewRange) return 'review';
  return run.flowType === 'qa' ? 'proof' : run.flowType;
}

/**
 * The model of a trial. A session often reports its model without the provider the trial asked for
 * (`local/m1`, then `m1`), so that pair keeps one name before and after the first turn.
 */
export function evalRunModel({ metrics }: Pick<EvalLiveRun, 'metrics'>): string {
  const { model, actualModel } = metrics;
  if (!actualModel) return model ?? '';
  return model?.endsWith(`/${actualModel}`) ? model : actualModel;
}

/** The harness a trial recorded or asked for; empty when only its runner is known. */
export function evalRunHarnessProfile(
  run: Pick<EvalLiveRun, 'harnessProfile' | 'requestedHarnessProfile'>,
): string {
  // Summary rows leave the full profile out and keep the id that was asked for.
  return run.harnessProfile?.id ?? run.requestedHarnessProfile ?? '';
}

export interface EvalLiveRollup {
  key: string;
  /** The trials behind the row, in the order they were given. */
  runIds: string[];
  profile: string;
  armMode: EvalArmMode | null;
  /** Recipe libraries the trials named, sorted. */
  libraries: string[];
  runner: string;
  /** Harness profile id; empty when only the runner is known. */
  harness: string;
  model: string;
  trials: number;
  active: number;
  done: number;
  failed: number;
  /** Trials that opted in to review and fix rounds and got a final verdict, and how many passed. */
  reviewed: number;
  passed: number;
  /** Fix rounds the reviewed trials used. */
  fixRounds: number;
  /** Sum over the priced trials only; an unmetered trial is never $0. */
  costUsd: number;
  pricedTrials: number;
}

function emptyRollup(run: EvalLiveRun, key: string): EvalLiveRollup {
  return {
    key,
    runIds: [],
    profile: evalRunProfile(run),
    armMode: evalRunArmMode(run),
    libraries: [],
    runner: run.metrics.runner ?? '',
    harness: evalRunHarnessProfile(run),
    model: evalRunModel(run),
    trials: 0,
    active: 0,
    done: 0,
    failed: 0,
    reviewed: 0,
    passed: 0,
    fixRounds: 0,
    costUsd: 0,
    pricedTrials: 0,
  };
}

function addTrial(row: EvalLiveRollup, run: EvalLiveRun): void {
  row.trials++;
  row.runIds.push(run.id);
  row[evalRunOutcome(run)]++;
  const rounds = evalRunFixRounds(run);
  if (rounds && (rounds.state === 'pass' || rounds.state === 'issues')) {
    row.reviewed++;
    row.fixRounds += rounds.used;
    if (rounds.state === 'pass') row.passed++;
  }
  if (run.metrics.costEstimate != null) {
    row.costUsd += run.metrics.costEstimate;
    row.pricedTrials++;
  }
  for (const library of evalRunDisplay(run)?.armLibraries ?? [])
    if (!row.libraries.includes(library)) row.libraries.push(library);
}

/** Names the scorecard a trial counts in. A link keeps it, so it holds no order and no count. */
export function evalLiveRollupKey(run: EvalLiveRun): string {
  return JSON.stringify([
    evalRunProfile(run),
    evalRunArmMode(run),
    run.metrics.runner ?? '',
    evalRunHarnessProfile(run),
    evalRunModel(run),
  ]);
}

/** One scorecard per task profile, arm mode, runner, harness and model. Runs that are not trials are left out. */
export function evalLiveRollups(runs: readonly EvalLiveRun[]): EvalLiveRollup[] {
  const rows = new Map<string, EvalLiveRollup>();
  for (const run of runs) {
    if (!isEvalTrialRun(run)) continue;
    const key = evalLiveRollupKey(run);
    let row = rows.get(key);
    if (!row) rows.set(key, (row = emptyRollup(run, key)));
    addTrial(row, run);
  }
  for (const row of rows.values()) row.libraries.sort();
  // The arms of one model sit next to each other, the baseline first.
  return [...rows.values()].sort(
    (a, b) =>
      a.profile.localeCompare(b.profile) ||
      a.model.localeCompare(b.model) ||
      a.runner.localeCompare(b.runner) ||
      a.harness.localeCompare(b.harness) ||
      (a.armMode ?? '').localeCompare(b.armMode ?? ''),
  );
}

/**
 * The review verdicts of a scorecard, apart from the trials without one: a pass rate over the
 * reviewed trials alone would otherwise read as one over all of them.
 */
export function evalLiveReviewView(
  row: Pick<EvalLiveRollup, 'trials' | 'active' | 'reviewed' | 'passed' | 'fixRounds'>,
): { verdict: string; unreviewed: string } {
  const { trials, active, reviewed, passed, fixRounds } = row;
  if (!reviewed)
    return { verdict: active ? 'No review verdict yet' : 'Unreviewed', unreviewed: '' };
  const rate = Math.round((100 * passed) / reviewed);
  return {
    verdict: `${passed}/${reviewed} passed (${rate}%) · ${fixRounds} fix round${fixRounds === 1 ? '' : 's'}`,
    unreviewed: reviewed < trials ? `${trials - reviewed} unreviewed` : '',
  };
}

/** What both apps print on a live scorecard. */
export function evalLiveRollupView(row: EvalLiveRollup) {
  const count = (value: number, one: string) => `${value} ${one}${value === 1 ? '' : 's'}`;
  const arm = row.armMode ? EVAL_ARM_MODE_LABELS[row.armMode] : 'Recipes not recorded';
  return {
    title: [row.harness || row.runner, row.model].filter(Boolean).join(' × ') || 'Unknown model',
    arm: row.libraries.length ? `${arm}: ${row.libraries.join(', ')}` : arm,
    counts: [
      count(row.trials, 'trial'),
      `${row.active} active`,
      `${row.done} done`,
      `${row.failed} failed`,
    ].join(' · '),
    review: row.reviewed
      ? `${row.passed}/${row.reviewed} passed review (${Math.round((100 * row.passed) / row.reviewed)}%) · ${count(row.fixRounds, 'fix round')}`
      : 'No review verdict yet',
    cost: row.pricedTrials
      ? `Est. $${row.costUsd.toFixed(2)} · ${row.pricedTrials}/${row.trials} priced`
      : 'Unmetered',
  };
}
