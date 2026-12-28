// Past live trials as dataset cases: one row per target, whether a dataset already stores it, and
// what its stored case still lacks. Nothing here invents text a trial did not record.
import {
  type EvalCase,
  type EvalDatasetCase,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetGetResult,
  evalExperimentSource,
  evalLaunchCaseProblem,
  type EvalMetadata,
  type EvalPackageSource,
  type EvalReviewRange,
  evalRunDisplay,
  type EvalRunDisplayCarrier,
  evalSourceProvenance,
  isEvalDatasetCaseFields,
  isEvalTrialRun,
  runDisplayTitle,
  runLinkedTicketsView,
  type RunTicketSource,
} from '@farmslot/protocol';

import {
  evalCaseKeys,
  evalTargetKeys,
  type EvalTrialRow,
  type EvalTrialTarget,
  evalTrialTarget,
} from './eval-live-trials.js';

export interface EvalImportTarget<T extends EvalTrialRow = EvalTrialRow> extends EvalTrialTarget {
  key: string;
  title: string;
  /** `owner/repo#123`, or the case's own label. */
  reference: string;
  /** The newest first. */
  runs: T[];
  /** Labels of the datasets that hold this target. */
  savedIn: string[];
}

function targetKey(target: EvalTrialTarget, run: EvalTrialRow): string {
  const { project, repo, prNumber, baseSha, taskProfile, range } = target;
  // A trial that names no repository is only ever the same work as its own experiment.
  const own = repo && (prNumber || baseSha) ? null : (target.caseId ?? run.familyId);
  return JSON.stringify([project, repo, prNumber, baseSha, taskProfile, range, own]);
}

/** Every live trial grouped by target, the most recently run first. */
export function evalImportTargets<T extends EvalTrialRow>(
  runs: readonly T[],
  datasets: readonly EvalDatasetGetResult[],
): EvalImportTarget<T>[] {
  const saved = new Map<string, Set<string>>();
  for (const { dataset, cases } of datasets)
    for (const entry of cases)
      for (const key of evalCaseKeys(entry))
        saved.set(key, (saved.get(key) ?? new Set<string>()).add(dataset.label));
  const targets = new Map<string, EvalImportTarget<T>>();
  const newest = runs.filter(isEvalTrialRun).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const run of newest) {
    const target = evalTrialTarget(run);
    const key = targetKey(target, run);
    let row = targets.get(key);
    if (!row) {
      const { title } = runDisplayTitle(run);
      row = {
        ...target,
        key,
        title,
        reference: evalRunDisplay(run)?.caseLabel ?? run.ticketOrPr,
        runs: [],
        savedIn: [],
      };
      targets.set(key, row);
    }
    row.runs.push(run);
    for (const caseKey of evalTargetKeys(target))
      for (const label of saved.get(caseKey) ?? [])
        if (!row.savedIn.includes(label)) row.savedIn.push(label);
  }
  return [...targets.values()];
}

export function filterEvalImportTargets<T extends EvalTrialRow>(
  targets: readonly EvalImportTarget<T>[],
  filter: { search: string; project: string; includeSaved: boolean },
): EvalImportTarget<T>[] {
  const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean);
  return targets.filter((target) => {
    if (!filter.includeSaved && target.savedIn.length) return false;
    if (filter.project && target.project !== filter.project) return false;
    const { title, reference, project, taskProfile, baseSha, caseId } = target;
    const text = [title, reference, project, taskProfile, baseSha, caseId, ...target.savedIn]
      .join('\n')
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** One run per experiment, the newest first: trials of one experiment share its stored case. */
export function evalImportSources<T extends EvalTrialRow>(target: EvalImportTarget<T>): T[] {
  const families = new Set<string>();
  return target.runs.filter(
    (run) => !families.has(run.familyId) && Boolean(families.add(run.familyId)),
  );
}

type ImportFields = EvalDatasetCaseUpsertParams['case'];

export type EvalImportCase =
  | { fields: ImportFields; problem?: undefined }
  | { problem: string; fields?: undefined };

type ImportRun = RunTicketSource & EvalRunDisplayCarrier;

/** The ticket a trial's run names, or the key its source title or branch holds. */
function runTicket(run: ImportRun) {
  const named = runLinkedTicketsView(run).tickets.find((ticket) => ticket.named);
  return named
    ? { jiraKey: named.ref, jiraUrl: named.url }
    : { jiraKey: evalRunDisplay(run)?.jiraKey };
}

/** What the run recorded, without its ticket when the case already names another one. */
function recordedProvenance(source: EvalPackageSource, own?: EvalMetadata, run?: ImportRun) {
  const { jiraKey, jiraUrl, ...rest } = evalSourceProvenance(source, run && runTicket(run));
  const ticket = {
    ...(jiraKey ? { jiraKey } : {}),
    ...(jiraUrl ? { jiraUrl } : {}),
  };
  const other = (['jiraKey', 'jiraUrl'] as const).some(
    (key) => own?.[key] !== undefined && own[key] !== ticket[key],
  );
  return other ? rest : { ...rest, ...ticket };
}

/** The case to store for a trial, from the case its experiment recorded, or why it cannot be. */
export function evalImportCase(
  stored: EvalCase | undefined,
  title: string,
  project: string,
  run?: ImportRun,
): EvalImportCase {
  if (!stored) return { problem: 'Its experiment record is gone, so the case cannot be rebuilt.' };
  const { source, taskProfile, problemStatement, proof, reviewInput, metadata } = stored;
  if (!problemStatement?.trim())
    return {
      problem: 'Missing problemStatement: the trial recorded no ticket text. Add the case by hand.',
    };
  const launch = evalExperimentSource(source);
  if (!launch) return { problem: 'Missing packagePath: its source package has no recorded file.' };
  const range: Partial<EvalReviewRange> =
    taskProfile === 'review'
      ? { baseCommit: reviewInput?.source.baseSha, headCommit: reviewInput?.source.headSha }
      : {};
  const label = stored.label?.trim() || title;
  const problem = evalLaunchCaseProblem({
    label,
    objective: problemStatement,
    taskProfile,
    source: launch,
    ...range,
    ...(proof
      ? {
          proof: {
            acceptanceCriteria: proof.acceptanceCriteria,
            qaProfileId: proof.qa.profile.id,
          },
        }
      : {}),
  });
  if (problem) return { problem };
  // Operator-only: where the case comes from, which no launch sends to a worker.
  const kept = { ...recordedProvenance(source, metadata, run), ...metadata };
  const fields: ImportFields = {
    source,
    taskProfile,
    label,
    problemStatement,
    // The digest its trials ran under, so the stored case is the same work.
    objectiveHash: stored.objectiveHash,
    ...range,
    ...(proof ? { proof } : {}),
    ...(Object.keys(kept).length ? { metadata: kept } : {}),
  };
  // Without a repository, only its id ties the stored case to the trials it came from.
  if (!evalCaseKeys({ ...fields, project }).length) fields.caseId = stored.caseId;
  return isEvalDatasetCaseFields(fields)
    ? { fields }
    : { problem: 'Its recorded case has fields a dataset cannot store.' };
}

/** The stored case that already asks this of the same target, whichever dataset lists it. */
export function evalImportStoredCase(
  fields: ImportFields,
  project: string,
  stored: Iterable<EvalDatasetCase>,
): EvalDatasetCase | undefined {
  const keys = new Set(evalCaseKeys({ ...fields, project }));
  const problem = fields.problemStatement?.trim();
  for (const entry of stored)
    if (
      evalCaseKeys(entry).some((key) => keys.has(key)) &&
      (entry.objectiveHash === fields.objectiveHash || entry.problemStatement?.trim() === problem)
    )
      return entry;
  return undefined;
}

/** What names a stored case in an upsert. Every field left out keeps its stored value. */
export function evalStoredCaseFields(entry: EvalDatasetCase): ImportFields {
  const { caseId, taskProfile, source, objectiveHash, proof, baseCommit, headCommit } = entry;
  return {
    caseId,
    taskProfile,
    source,
    objectiveHash,
    ...(proof ? { proof } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    ...(headCommit ? { headCommit } : {}),
  };
}

export interface EvalImportDestination {
  /** Empty creates a dataset. */
  datasetId: string;
  label: string;
  /** Project of the chosen dataset; empty for a new one. */
  project: string;
}

/** Why these targets cannot be saved there; null when they can. A dataset holds one project. */
export function evalImportDestinationProblem(
  destination: EvalImportDestination,
  targets: readonly Pick<EvalImportTarget, 'project'>[],
): string | null {
  if (!targets.length) return 'Select at least one target.';
  if (destination.datasetId) return null;
  const projects = [...new Set(targets.map((target) => target.project))].sort();
  if (projects.length > 1)
    return `A dataset holds one project, and these targets span ${projects.join(', ')}. Filter by project first.`;
  return destination.label.trim() ? null : 'Name the new dataset.';
}
