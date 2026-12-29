// Every stored case once, whatever datasets hold it, with its live trials from all of them. Also
// which datasets a newer version replaced. Pure: reads only what the dataset list brought along.
import {
  EVAL_FILTER_VIEW,
  evalCaseFilterGroups,
  type EvalCaseSort,
  type EvalDatasetCase,
  evalDatasetFilterGroups,
  type EvalDatasetSummary,
  type EvalFilterGroup,
  evalReferenceView,
  type EvalTrialRow,
  filterEvalCases,
  sortEvalCases,
  type ViewStateValues,
} from '@farmslot/protocol';

import type { EvalDatasetTrials, EvalStoredDataset } from './eval-live-trials.js';
import { canonicalSourceIdentity } from './eval-suite-helpers.js';

type Values = Pick<ViewStateValues, 'get'>;
type DatasetIdentity = Pick<EvalDatasetSummary, 'datasetId' | 'project' | 'label' | 'caseCount'>;

export interface EvalCatalogMember {
  datasetId: string;
  label: string;
  entry: EvalDatasetCase;
}

export interface EvalCatalogCase<T = EvalTrialRow> {
  key: string;
  /** The record shown and launched, and the dataset it is in: the newest that is not replaced. */
  entry: EvalDatasetCase;
  datasetId: string;
  /** Every record of the case, the shown one first. */
  members: readonly EvalCatalogMember[];
  /** Live trials of every record, each once; undefined while they are still counted. */
  trials: readonly T[] | undefined;
}

/**
 * The objective's digest tells a case, or its source when it has none. Project and profile are part
 * of it: two projects can ask the same words of different code, and a proof is not a fix. So is the
 * pull request, and the range of a review without one, as reviews share generic instructions. A
 * pull request reviewed again at another range stays one case.
 */
export function evalCaseKey(entry: EvalDatasetCase): string {
  const { project, taskProfile, source } = entry;
  const objective = entry.objectiveHash?.trim();
  const range = `${entry.baseCommit}..${entry.headCommit}`.toLowerCase();
  const change =
    source.kind === 'merged-pr'
      ? canonicalSourceIdentity(source)
      : taskProfile === 'review'
        ? range
        : '';
  return JSON.stringify([
    project,
    taskProfile,
    ...(objective ? [objective, change] : [canonicalSourceIdentity(source)]),
  ]);
}

export function evalCaseTitle(entry: EvalDatasetCase): string {
  return entry.label?.trim() || evalReferenceView(entry.source).title || entry.caseId;
}

/** `Name v2` and `name-v2` as a name and a version; without a suffix it is the first one. */
function versionOf(text: string): { base: string; version: number } {
  const match = /^(.+?)[\s._-]+v(\d+)$/i.exec(text.trim());
  return match
    ? { base: match[1].toLowerCase(), version: Number(match[2]) }
    : { base: text.trim().toLowerCase(), version: 1 };
}

/** Datasets with a later version that holds cases in the same project, by id or by name. */
export function supersededEvalDatasets(datasets: readonly DatasetIdentity[]): Set<string> {
  const newest = new Map<string, number>();
  const names = ({ project, datasetId, label }: DatasetIdentity) =>
    [
      ['id', datasetId],
      ['label', label],
    ].map(([kind, text]) => {
      const { base, version } = versionOf(text);
      return { key: JSON.stringify([project, kind, base]), version };
    });
  for (const dataset of datasets)
    if (dataset.caseCount)
      for (const { key, version } of names(dataset))
        newest.set(key, Math.max(version, newest.get(key) ?? 0));
  return new Set(
    datasets
      .filter((dataset) => names(dataset).some(({ key, version }) => version < newest.get(key)!))
      .map(({ datasetId }) => datasetId),
  );
}

export function evalCasesCatalog<T extends EvalTrialRow>(
  stored: readonly EvalStoredDataset[],
  trialsOf: (datasetId: string) => EvalDatasetTrials<T> | undefined,
): EvalCatalogCase<T>[] {
  const replaced = supersededEvalDatasets(
    stored.map(({ dataset, cases }) => ({ ...dataset, caseCount: cases.length })),
  );
  const groups = new Map<string, EvalCatalogMember[]>();
  for (const { dataset, cases } of stored)
    for (const entry of cases) {
      const key = evalCaseKey(entry);
      const member = { datasetId: dataset.datasetId, label: dataset.label, entry };
      const members = groups.get(key);
      if (members) members.push(member);
      else groups.set(key, [member]);
    }
  return [...groups].map(([key, found]) => {
    const members = found.sort(
      (a, b) =>
        Number(replaced.has(a.datasetId)) - Number(replaced.has(b.datasetId)) ||
        b.entry.updatedAt.localeCompare(a.entry.updatedAt),
    );
    const trials = new Map<string, T>();
    let counted = true;
    for (const { datasetId, entry } of members) {
      const own = trialsOf(datasetId);
      if (!own) counted = false;
      for (const run of own?.byCase.get(entry.caseId) ?? []) trials.set(run.id, run);
    }
    const [{ entry, datasetId }] = members;
    return { key, entry, datasetId, members, trials: counted ? [...trials.values()] : undefined };
  });
}

/** Each dataset of a case once, for its chips. */
export function evalCaseDatasets({ members }: Pick<EvalCatalogCase, 'members'>) {
  return [...new Map(members.map(({ datasetId, label }) => [datasetId, label]))].map(
    ([datasetId, label]) => ({ datasetId, label }),
  );
}

/** Rows whose trials are still counted stay, or the list would flash empty while it loads. */
export function matchesEvalCoverage(view: Values, trials: number | undefined): boolean {
  const coverage = view.get(EVAL_FILTER_VIEW.coverage);
  return !coverage || trials === undefined || (coverage === 'with') === trials > 0;
}

export const EVAL_COVERAGE_GROUP: EvalFilterGroup = {
  field: EVAL_FILTER_VIEW.coverage,
  label: 'Coverage',
  options: [
    { value: 'with', label: 'Has live trials' },
    { value: 'none', label: 'Unrun' },
  ],
};

export function evalCatalogFilterGroups(
  datasets: readonly EvalDatasetSummary[],
  rows: readonly EvalCatalogCase<unknown>[],
  view: Values,
): EvalFilterGroup[] {
  const entries = rows.flatMap(({ members }) => members.map(({ entry }) => entry));
  return [
    ...evalDatasetFilterGroups(datasets, view).filter(
      ({ field }) => field === EVAL_FILTER_VIEW.project,
    ),
    ...evalCaseFilterGroups(entries, view),
    {
      field: EVAL_FILTER_VIEW.dataset,
      label: 'Dataset',
      options: datasets
        .map(({ datasetId, label }) => ({ value: datasetId, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    },
    EVAL_COVERAGE_GROUP,
  ];
}

/** The case as `datasetId` has it, so a list of one dataset shows and launches that record. */
function asIn<T>(row: EvalCatalogCase<T>, datasetId: string): EvalCatalogCase<T> {
  const member = row.members.find((it) => it.datasetId === datasetId);
  return member ? { ...row, datasetId, entry: member.entry } : row;
}

/** A case matches when any of its records does. */
export function filterEvalCatalog<T>(
  rows: readonly EvalCatalogCase<T>[],
  view: Values,
): EvalCatalogCase<T>[] {
  const project = view.get(EVAL_FILTER_VIEW.project);
  const dataset = view.get(EVAL_FILTER_VIEW.dataset);
  const found = rows.filter(
    ({ entry, members, trials }) =>
      (!project || entry.project === project) &&
      (!dataset || members.some(({ datasetId }) => datasetId === dataset)) &&
      matchesEvalCoverage(view, trials?.length) &&
      filterEvalCases(
        members.map((member) => member.entry),
        view,
      ).length > 0,
  );
  return dataset ? found.map((row) => asIn(row, dataset)) : found;
}

export function sortEvalCatalog<T>(
  rows: readonly EvalCatalogCase<T>[],
  sort: EvalCaseSort,
): EvalCatalogCase<T>[] {
  if (sort === 'name')
    return [...rows].sort((a, b) =>
      evalCaseTitle(a.entry).localeCompare(evalCaseTitle(b.entry), undefined, { numeric: true }),
    );
  const byEntry = new Map(rows.map((row) => [row.entry, row]));
  const newest = sortEvalCases([...byEntry.keys()], 'newest').map((entry) => byEntry.get(entry)!);
  return sort === 'newest'
    ? newest
    : newest.sort((a, b) => (b.trials?.length ?? 0) - (a.trials?.length ?? 0));
}
