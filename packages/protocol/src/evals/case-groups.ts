// Live eval trials by the case they ran, across batches, and what each relaunch changed since the
// run before it. Shared so both apps group, count and word them alike.
import { type EvalRunGroup, evalRunGroups, isEvalTrialRun } from '../runs/eval-run-groups.js';
import { evalTrialSetup } from '../runs/eval-run-setup.js';
import { type RunListRow } from '../runs/list-row.js';
import { runWorkerEffort } from '../runs/run-engine-label.js';
import { evalRunDisplay, runDisplayTitle } from '../runs/run-title.js';
import type { EvalLiveGrouping, EvalSort } from '../surfaces/eval-view-state.js';

import { sortEvalRuns } from './list-sort.js';
import { evalRunHarnessProfile, evalRunModel } from './live-rollup.js';
import { evalTargetKeys, evalTrialTarget } from './trial-target.js';

/**
 * The case a trial ran; its own experiment when the record names no case, pull request or ref.
 * Saving a trial to a dataset gives its case another id, so what it worked on and was asked to do
 * comes first. Two cases may share a pull request and ask different things.
 */
export function evalCaseKey(run: RunListRow): string {
  const keys = evalTargetKeys(evalTrialTarget(run));
  const asked = evalRunDisplay(run)?.taskSummary;
  if (asked && keys.length > 1) return JSON.stringify([keys.at(-1), asked]);
  return keys[0] ?? run.familyId;
}

export interface EvalLiveGroup extends EvalRunGroup<RunListRow> {
  /** Short form of `key` for a link. */
  id: string;
  title: string;
  /** The title with its reference, for a list to pick a case from. */
  label: string;
  /** `5 trials in 2 batches, 1 active`. */
  counts: string;
}

/** FNV-1a: a link needs a short stable name, not a secret one. */
function shortId(key: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++)
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0;
  return hash.toString(36);
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** One formatter for a whole list: making one costs far more than using it. */
const launchedAt = () =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

function groupTitle(kind: EvalRunGroup<RunListRow>['kind'], run: RunListRow): string {
  return kind === 'trial'
    ? runDisplayTitle(run).title
    : `${run.ticketOrPr} · ${run.project} · ${run.flowType}`;
}

export function evalLiveGroups(
  runs: readonly RunListRow[],
  by: EvalLiveGrouping,
  sort?: EvalSort,
): EvalLiveGroup[] {
  const groups = evalRunGroups(runs, sort, by === 'case' ? evalCaseKey : undefined);
  const batchTime = by === 'batch' ? launchedAt() : undefined;
  const listed = groups.map((group) => {
    const { key, kind, active } = group;
    const [first] = group.runs;
    const title = groupTitle(kind, first);
    // Batches of one case read alike, so a list to pick from says when each ran.
    const when = batchTime ? ` · ${batchTime.format(new Date(first.createdAt))}` : '';
    const caseLabel = kind === 'trial' ? evalRunDisplay(first)?.caseLabel : undefined;
    const batches = new Set(group.runs.map(({ familyId }) => familyId)).size;
    const count = plural(group.runs.length, kind === 'trial' ? 'trial' : 'held candidate');
    return {
      ...group,
      id: shortId(key),
      title,
      label: `${caseLabel && caseLabel !== title ? `${caseLabel} · ` : ''}${title}${when}`,
      counts: `${count}${batches > 1 ? ` in ${batches} batches` : ''}, ${active} active`,
    };
  });
  // Two tasks on one pull request are told apart by what each asks.
  const seen = new Map<string, number>();
  for (const { label } of listed) seen.set(label, (seen.get(label) ?? 0) + 1);
  return listed.map((group) => {
    const asked = evalRunDisplay(group.runs[0])?.taskSummary;
    return asked && (seen.get(group.label) ?? 0) > 1
      ? { ...group, label: `${group.label} · ${asked}` }
      : group;
  });
}

export type EvalSetupField = 'runner' | 'model' | 'effort' | 'recipes' | 'skills' | 'harness';

export interface EvalSetupChange {
  field: EvalSetupField;
  from: string;
  to: string;
}

export interface EvalRelaunch {
  priorRunId: string;
  /** Empty when the case ran again with the same setup. */
  changes: EvalSetupChange[];
}

/** A row the gateway served in full holds the record the short form comes from. */
const setupOf = (run: RunListRow) =>
  run.engineState?.evalExperiment?.setup ?? evalTrialSetup(run) ?? {};

function recipesOf(run: RunListRow): string {
  const display = evalRunDisplay(run);
  if (display?.noRecipes) return 'none';
  return [...(display?.armLibraries ?? [])].sort().join(' + ') || 'default';
}

/** The same libraries at another version, such as `mm-harness 1.4.0` to `mm-harness 1.5.0`. */
function versionChange(prior: RunListRow, run: RunListRow): EvalSetupChange[] {
  const before = new Map(setupOf(prior).libraries?.map(({ name, head }) => [name, head]));
  const moved = (setupOf(run).libraries ?? []).flatMap(({ name, head }) => {
    const old = before.get(name);
    return old && old !== head ? [{ name, old, head }] : [];
  });
  if (!moved.length) return [];
  return [
    {
      field: 'recipes',
      from: moved.map(({ name, old }) => `${name} ${old}`).join(', '),
      to: moved.map(({ name, head }) => `${name} ${head}`).join(', '),
    },
  ];
}

/** Nothing is said about a value that either run did not record. */
export function evalSetupChanges(prior: RunListRow, run: RunListRow): EvalSetupChange[] {
  const change = (field: EvalSetupField, read: (row: RunListRow) => string): EvalSetupChange[] => {
    const [from, to] = [read(prior), read(run)];
    return from && to && from !== to ? [{ field, from, to }] : [];
  };
  const runner = change('runner', ({ metrics }) => metrics.runner ?? '');
  // Another runner brings its own harness along, which only says the same thing twice.
  const ownHarness =
    runner.length > 0 && !prior.requestedHarnessProfile && !run.requestedHarnessProfile;
  const recipes = change('recipes', recipesOf);
  return [
    ...runner,
    ...change('model', evalRunModel),
    ...change('effort', (row) => runWorkerEffort(row) ?? 'default'),
    ...(recipes.length ? recipes : versionChange(prior, run)),
    ...change('skills', (row) => setupOf(row).skills ?? 'default'),
    ...(ownHarness
      ? []
      : change('harness', (row) => setupOf(row).harness ?? evalRunHarnessProfile(row))),
  ];
}

/**
 * Every trial that ran its case again, with what changed since the run before. Read from all trials
 * a list knows, so a filter that hides the run before does not change what is compared.
 */
export function evalRelaunches(runs: readonly RunListRow[]): Map<string, EvalRelaunch> {
  const relaunches = new Map<string, EvalRelaunch>();
  const last = new Map<string, RunListRow>();
  for (const run of sortEvalRuns(runs, 'oldest')) {
    if (!isEvalTrialRun(run)) continue;
    const key = evalCaseKey(run);
    const prior = last.get(key);
    if (prior)
      relaunches.set(run.id, { priorRunId: prior.id, changes: evalSetupChanges(prior, run) });
    last.set(key, run);
  }
  return relaunches;
}
