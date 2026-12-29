// Which live trials of this gateway belong to a stored dataset and to each of its cases. The
// imported benchmark archive is matched apart from this, in `eval-dataset-model.ts`.
import {
  type EvalBenchTrial,
  evalCaseBaseSha,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  type EvalDatasetManifest,
  evalRunDisplay,
  evalRunProfile,
  isEvalTrialRun,
  isFullCommit,
  isTerminalRunStatus,
  type RunListRow,
  viewChoiceField,
} from '@farmslot/protocol';

/** Set while the live matrix shows only the trials of the link's `dataset`, or of its `evalCase`. */
export const EVAL_LIVE_SCOPE = viewChoiceField('from', '', ['', 'dataset']);

export type EvalTrialRow = Pick<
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
  | 'startRef'
>;

/** What a trial worked on, read from its list row. */
export interface EvalTrialTarget {
  project: string;
  taskProfile: string;
  repo: string | null;
  prNumber: number | null;
  baseSha: string | null;
  caseId: string | null;
  /** The dataset its launch named; null for most trials, which predate stored datasets. */
  datasetId: string | null;
  /** `base..head` of a review trial. */
  range: string | null;
}

const commit = (value: string | undefined) => (isFullCommit(value) ? value.toLowerCase() : null);
const rangeOf = (range?: { baseCommit?: string; headCommit?: string }) =>
  range?.baseCommit && range.headCommit
    ? `${range.baseCommit}..${range.headCommit}`.toLowerCase()
    : null;

export function evalTrialTarget(run: EvalTrialRow): EvalTrialTarget {
  const display = evalRunDisplay(run);
  const experiment = run.engineState?.evalExperiment;
  return {
    project: run.project,
    taskProfile: evalRunProfile(run),
    repo: display?.sourceRepo?.toLowerCase() ?? null,
    prNumber: display?.sourcePrNumber ?? null,
    baseSha:
      commit(experiment?.blind?.baseSha) ??
      commit(run.startRef?.resolvedSha) ??
      commit(run.startRef?.requestedRef),
    caseId: display?.caseId ?? null,
    datasetId: experiment?.suiteId ?? null,
    range: rangeOf(display?.reviewRange),
  };
}

/** The dataset every compared trial was launched from; the link may still name another one. */
export function evalComparedDataset(runs: readonly EvalTrialRow[]): string | null {
  const [first, ...others] = runs.map((run) => evalTrialTarget(run).datasetId);
  return first && others.every((id) => id === first) ? first : null;
}

type TargetFields = Omit<EvalTrialTarget, 'datasetId'>;

/**
 * Two records with a key in common are the same work. A merged PR is one case whatever base its
 * trials started from, as in the gateway's own case identity; a pinned ref is told by its base.
 */
export function evalTargetKeys(target: TargetFields): string[] {
  const { project, taskProfile, repo, prNumber, baseSha, caseId, range } = target;
  const key = (...parts: (string | number | null)[]) =>
    JSON.stringify([project, taskProfile, range, ...parts]);
  return [
    // A launch records the stored id in lower case and cut to 80 characters.
    ...(caseId ? [key('case', caseId.toLowerCase().slice(0, 80))] : []),
    ...(repo && prNumber ? [key('pr', repo, prNumber)] : []),
    ...(repo && !prNumber && baseSha ? [key('ref', repo, baseSha)] : []),
  ];
}

type CaseFields = Pick<
  EvalDatasetCase,
  'project' | 'taskProfile' | 'source' | 'baseCommit' | 'headCommit'
> & { caseId?: string };

/** The same keys for a stored case, or for one about to be stored. */
export function evalCaseKeys(entry: CaseFields): string[] {
  const { source } = entry;
  const repo =
    source.kind === 'merged-pr'
      ? source.repo
      : source.kind === 'git-ref'
        ? source.repository
        : undefined;
  return evalTargetKeys({
    project: entry.project,
    taskProfile: entry.taskProfile,
    repo: repo?.toLowerCase() ?? null,
    prNumber: source.kind === 'merged-pr' ? source.prNumber : null,
    baseSha: evalCaseBaseSha(source)?.toLowerCase() ?? null,
    caseId: entry.caseId ?? null,
    range: entry.taskProfile === 'review' ? rangeOf(entry) : null,
  });
}

export interface EvalTrialIndex<T> {
  /** Trials whose launch named a dataset that is stored here. */
  byDataset: ReadonlyMap<string, readonly T[]>;
  /** Every other trial, by what it worked on. */
  byKey: ReadonlyMap<string, readonly T[]>;
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

/**
 * One pass over the runs, so each dataset and case is then a lookup. A trial that named another
 * stored dataset stays with that one; an id nothing here stores says nothing about where it belongs.
 */
export function indexEvalTrials<T extends EvalTrialRow>(
  runs: readonly T[],
  storedDatasetIds: Iterable<string>,
): EvalTrialIndex<T> {
  const stored = new Set(storedDatasetIds);
  const byDataset = new Map<string, T[]>();
  const byKey = new Map<string, T[]>();
  for (const run of runs) {
    if (!isEvalTrialRun(run)) continue;
    const target = evalTrialTarget(run);
    if (target.datasetId && stored.has(target.datasetId)) append(byDataset, target.datasetId, run);
    else for (const key of evalTargetKeys(target)) append(byKey, key, run);
  }
  return { byDataset, byKey };
}

export interface EvalDatasetTrials<T> {
  /** Every live trial of the dataset, once, the newest first. */
  all: readonly T[];
  byCase: ReadonlyMap<string, readonly T[]>;
}

const newestFirst = <T extends EvalTrialRow>(runs: Iterable<T>): T[] =>
  [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** A stored dataset with its cases, from its own read or from a list that brought them along. */
export interface EvalStoredDataset {
  dataset: Omit<EvalDatasetManifest, 'items'>;
  cases: EvalDatasetCase[];
  references?: EvalDatasetGetResult['references'];
}

export function evalDatasetTrials<T extends EvalTrialRow>(
  index: EvalTrialIndex<T>,
  { dataset, cases }: EvalStoredDataset,
): EvalDatasetTrials<T> {
  const named = index.byDataset.get(dataset.datasetId) ?? [];
  const namedByKey = new Map<string, T[]>();
  for (const run of named)
    for (const key of evalTargetKeys(evalTrialTarget(run))) append(namedByKey, key, run);
  const all = new Set(named);
  const caseKeys = new Map(cases.map((entry) => [entry.caseId, evalCaseKeys(entry)]));
  // Cases may share a PR and differ in what they ask. A trial that names one of them is only its.
  const owners = new Map([...caseKeys].map(([caseId, [own]]) => [own, caseId]));
  const ownerOf = (run: T) => owners.get(evalTargetKeys(evalTrialTarget(run))[0]);
  const byCase = new Map<string, readonly T[]>();
  for (const entry of cases) {
    const found = new Set<T>();
    for (const key of caseKeys.get(entry.caseId) ?? [])
      for (const map of [namedByKey, index.byKey])
        for (const run of map.get(key) ?? [])
          if ((ownerOf(run) ?? entry.caseId) === entry.caseId) found.add(run);
    for (const run of found) all.add(run);
    byCase.set(entry.caseId, newestFirst(found));
  }
  return { all: newestFirst(all), byCase };
}

export const evalTrialCount = (count: number) => `${count} live trial${count === 1 ? '' : 's'}`;

/** What a trial cost in time, turns and money; null for what it did not record. */
export interface EvalTrialUsage {
  minutes: number | null;
  turns: number | null;
  costUsd: number | null;
}

type TrialMetrics = Pick<RunListRow['metrics'], 'durationMs' | 'sessionTurns' | 'costEstimate'>;

export function evalLiveUsage({ metrics }: { metrics: TrialMetrics }): EvalTrialUsage {
  return {
    minutes: metrics.durationMs == null ? null : metrics.durationMs / 60_000,
    turns: metrics.sessionTurns ?? null,
    costUsd: metrics.costEstimate ?? null,
  };
}

export interface EvalLiveBaseline {
  label: string;
  /** Absent for an archived benchmark trial. */
  runId?: string;
  /** Absent while the baseline still runs: its totals would only be partial. */
  usage?: EvalTrialUsage;
}

type LiveRun = Pick<RunListRow, 'id' | 'status' | 'createdAt'> & { metrics: TrialMetrics };

/**
 * What the live trials of one case are compared with: the live trial that is pinned, else the one
 * archived trial of the baseline arm, else the first live trial that finished.
 */
export function evalLiveBaseline<T extends LiveRun>(
  trials: readonly T[],
  pinned: string,
  archived: { label: string; trials: readonly Pick<EvalBenchTrial, 'usage'>[] } | undefined,
  labelOf: (run: T) => string,
): EvalLiveBaseline | null {
  const live = (run: T): EvalLiveBaseline => ({
    label: labelOf(run),
    runId: run.id,
    ...(isTerminalRunStatus(run.status) ? { usage: evalLiveUsage(run) } : {}),
  });
  const chosen = trials.find((run) => run.id === pinned);
  if (chosen) return live(chosen);
  if (archived?.trials.length === 1) {
    const { wallMinutes, turns, costUsd } = archived.trials[0].usage;
    return {
      label: `${archived.label} (archived)`,
      usage: { minutes: wallMinutes, turns, costUsd },
    };
  }
  const [first] = trials
    .filter((run) => run.status === 'done')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return first ? live(first) : null;
}

export interface EvalUsageLine {
  text: string;
  /** Signed difference from the baseline; empty when either side is not recorded. */
  delta: string;
  /** Less is better; null when nothing differs. */
  better: boolean | null;
}

const USAGE_LINES: [keyof EvalTrialUsage, string, (value: number) => string][] = [
  ['minutes', 'Duration not recorded', (value) => `${value.toFixed(1)} min`],
  ['turns', 'Turns not recorded', (value) => `${value} turns`],
  ['costUsd', 'Unmetered', (value) => `$${value.toFixed(4)}`],
];

export function evalUsageLines(usage: EvalTrialUsage, base?: EvalTrialUsage): EvalUsageLine[] {
  return USAGE_LINES.map(([key, missing, format]) => {
    const value = usage[key];
    const other = base?.[key];
    if (value == null) return { text: missing, delta: '', better: null };
    const text = key === 'costUsd' ? `Est. ${format(value)}` : format(value);
    if (other == null) return { text, delta: '', better: null };
    const size = format(Math.abs(value - other));
    // Differences smaller than what is shown are none.
    if (size === format(0)) return { text, delta: 'same', better: null };
    return { text, delta: `${value > other ? '+' : '−'}${size}`, better: value < other };
  });
}
