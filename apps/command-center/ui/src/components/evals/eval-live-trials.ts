// Which live trials of this gateway belong to a stored dataset and to each of its cases. The
// imported benchmark archive is matched apart from this, in `eval-dataset-model.ts`.
import {
  evalCaseBaseSha,
  type EvalDatasetCase,
  type EvalDatasetGetResult,
  evalRunDisplay,
  evalRunProfile,
  isEvalTrialRun,
  isFullCommit,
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

type TargetFields = Omit<EvalTrialTarget, 'datasetId'>;

/** What a target is told by: its case id, and its PR, or its base commit when it has no PR. */
function targetParts({ repo, prNumber, baseSha, caseId }: TargetFields): (string | number)[][] {
  return [
    // A launch records the stored id in lower case and cut to 80 characters.
    ...(caseId ? [['case', caseId.toLowerCase().slice(0, 80)]] : []),
    ...(repo && prNumber ? [['pr', repo, prNumber]] : []),
    ...(repo && !prNumber && baseSha ? [['ref', repo, baseSha]] : []),
  ];
}

/**
 * Two records with a key in common are the same work. A merged PR is one case whatever base its
 * trials started from, as in the gateway's own case identity; a pinned ref is told by its base.
 */
export function evalTargetKeys(target: TargetFields): string[] {
  const { project, taskProfile, range } = target;
  return targetParts(target).map((parts) =>
    JSON.stringify([project, taskProfile, range, ...parts]),
  );
}

/** Two records with a key in common share a PR or commit, whatever was asked of it. */
const historyKeys = (target: TargetFields): string[] =>
  targetParts(target).map((parts) => JSON.stringify([target.project, ...parts]));

type CaseFields = Pick<
  EvalDatasetCase,
  'project' | 'taskProfile' | 'source' | 'baseCommit' | 'headCommit'
> & { caseId?: string };

function caseTarget(entry: CaseFields): TargetFields {
  const { source } = entry;
  const repo =
    source.kind === 'merged-pr'
      ? source.repo
      : source.kind === 'git-ref'
        ? source.repository
        : undefined;
  return {
    project: entry.project,
    taskProfile: entry.taskProfile,
    repo: repo?.toLowerCase() ?? null,
    prNumber: source.kind === 'merged-pr' ? source.prNumber : null,
    baseSha: evalCaseBaseSha(source)?.toLowerCase() ?? null,
    caseId: entry.caseId ?? null,
    range: entry.taskProfile === 'review' ? rangeOf(entry) : null,
  };
}

/** The same keys for a stored case, or for one about to be stored. */
export const evalCaseKeys = (entry: CaseFields): string[] => evalTargetKeys(caseTarget(entry));

export interface EvalTrialIndex<T> {
  /** Trials whose launch named a dataset that is stored here. */
  byDataset: ReadonlyMap<string, readonly T[]>;
  /** Those trials. No other dataset counts them. */
  claimed: ReadonlySet<T>;
  /** Every trial, by what it worked on. */
  byKey: ReadonlyMap<string, readonly T[]>;
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

/**
 * One pass over the runs, so each dataset and case is then a lookup. A dataset id that is not
 * stored, such as an old wave name, says nothing about where its trial belongs.
 */
export function indexEvalTrials<T extends EvalTrialRow>(
  runs: readonly T[],
  storedDatasetIds: Iterable<string>,
): EvalTrialIndex<T> {
  const stored = new Set(storedDatasetIds);
  const byDataset = new Map<string, T[]>();
  const claimed = new Set<T>();
  const byKey = new Map<string, T[]>();
  for (const run of runs) {
    if (!isEvalTrialRun(run)) continue;
    const target = evalTrialTarget(run);
    if (target.datasetId && stored.has(target.datasetId)) {
      append(byDataset, target.datasetId, run);
      claimed.add(run);
    }
    for (const key of historyKeys(target)) append(byKey, key, run);
  }
  return { byDataset, claimed, byKey };
}

export interface EvalDatasetTrials<T> {
  /** Every live trial of the dataset, once, the newest first. */
  all: readonly T[];
  /** Every live trial of a case's PR or commit, also those another dataset launched. */
  byCase: ReadonlyMap<string, readonly T[]>;
}

const newestFirst = <T extends EvalTrialRow>(runs: Iterable<T>): T[] =>
  [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

export function evalDatasetTrials<T extends EvalTrialRow>(
  index: EvalTrialIndex<T>,
  { dataset, cases }: EvalDatasetGetResult,
): EvalDatasetTrials<T> {
  const all = new Set(index.byDataset.get(dataset.datasetId));
  const byCase = new Map<string, readonly T[]>();
  for (const entry of cases) {
    const found = new Set<T>();
    for (const key of historyKeys(caseTarget(entry)))
      for (const run of index.byKey.get(key) ?? []) found.add(run);
    for (const run of found) if (!index.claimed.has(run)) all.add(run);
    byCase.set(entry.caseId, newestFirst(found));
  }
  return { all: newestFirst(all), byCase };
}

export const evalTrialCount = (count: number) => `${count} live trial${count === 1 ? '' : 's'}`;
