// Saves past live trials as dataset cases. Each target ends with its own outcome, so one that
// cannot be stored neither stops the others nor disappears.
import {
  type EvalDatasetCase,
  type EvalDatasetCaseInput,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateParams,
  type EvalDatasetCreateResult,
  type EvalTrialResultGetResult,
  Methods,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../gateway-client.js';
import { readStored } from '../shared/read-current.js';

import {
  type EvalImportCase,
  evalImportCase,
  type EvalImportDestination,
  evalImportSources,
  evalImportStoredCase,
  type EvalImportTarget,
} from './eval-import-model.js';
import type { EvalStoredDataset } from './eval-live-trials.js';

/** Trial records read at once. Each names a whole package, so a long selection is not one burst. */
const READS = 4;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readCase(target: EvalImportTarget): Promise<EvalImportCase> {
  let first: EvalImportCase | undefined;
  // An older experiment on the same target may hold the text the newest one lacks.
  for (const { id } of evalImportSources(target)) {
    let found: EvalImportCase;
    try {
      const { experimentManifest, run } = await readStored(
        resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, { runId: id }),
      );
      found = evalImportCase(experimentManifest?.case, target.title, target.project, run);
    } catch (error) {
      // Shown on the target's own row; the remaining targets are still worth reading.
      found = { problem: `Its trial record could not be read: ${reason(error)}` };
    }
    if (found.fields) return found;
    first ??= found;
  }
  return first ?? { problem: 'It has no trial to read a case from.' };
}

export interface EvalImportOutcome {
  /** Empty when no dataset was made, because nothing could be stored in it. */
  datasetId: string;
  saved: string[];
  /** The cases those targets became. Two bases of one merged PR are one case. */
  cases: Set<string>;
  /** Targets the dataset already held, left as they were. */
  present: string[];
  /** Why a target was not stored, by its key. */
  problems: Map<string, string>;
}

export async function saveEvalImport(
  targets: readonly EvalImportTarget[],
  destination: EvalImportDestination,
  stored: readonly EvalStoredDataset[],
  progress: (text: string) => void,
): Promise<EvalImportOutcome> {
  const outcome: EvalImportOutcome = {
    datasetId: destination.datasetId,
    saved: [],
    cases: new Set(),
    present: [],
    problems: new Map(),
  };
  const ready: (Pick<EvalImportTarget, 'key' | 'project'> & {
    fields: EvalDatasetCaseInput;
  })[] = [];
  const readable = targets.filter((target) => {
    if (!destination.datasetId || target.project === destination.project) return true;
    outcome.problems.set(
      target.key,
      `It belongs to ${target.project}, and ${destination.label} holds ${destination.project} cases.`,
    );
    return false;
  });
  let next = 0;
  const reader = async () => {
    while (next < readable.length) {
      const target = readable[next++];
      progress(`Reading target ${next} of ${readable.length}…`);
      const { fields, problem } = await readCase(target);
      if (fields) ready.push({ key: target.key, project: target.project, fields });
      else outcome.problems.set(target.key, problem);
    }
  };
  await Promise.all(Array.from({ length: READS }, reader));
  if (!ready.length) return outcome;

  if (!outcome.datasetId) {
    const params: EvalDatasetCreateParams = {
      project: readable[0].project,
      label: destination.label.trim(),
      description: 'Imported from past runs.',
    };
    const { dataset } = await gateway.request<EvalDatasetCreateResult>(
      Methods.EVAL_DATASET_CREATE,
      params,
    );
    outcome.datasetId = dataset.datasetId;
  }
  const held = stored.find(({ dataset }) => dataset.datasetId === outcome.datasetId)?.cases ?? [];
  const listed = new Set(held.map(({ caseId }) => caseId));
  const known = new Map<string, EvalDatasetCase>(
    stored.flatMap(({ cases }) => cases.map((entry) => [entry.caseId, entry])),
  );
  for (const [index, { key, project, fields }] of ready.entries()) {
    progress(`Saving case ${index + 1} of ${ready.length}…`);
    // A stored case is shared: it is listed here as it stands, never rewritten from a past run.
    const match = evalImportStoredCase(fields, project, known.values());
    if (match && (listed.has(match.caseId) || outcome.cases.has(match.caseId))) {
      (listed.has(match.caseId) ? outcome.present : outcome.saved).push(key);
      continue;
    }
    const params: EvalDatasetCaseUpsertParams = {
      datasetId: outcome.datasetId,
      case: match ? { caseId: match.caseId } : fields,
    };
    try {
      const { case: entry } = await gateway.request<EvalDatasetCaseUpsertResult>(
        Methods.EVAL_DATASET_CASE_UPSERT,
        params,
      );
      known.set(entry.caseId, entry);
      outcome.cases.add(entry.caseId);
      outcome.saved.push(key);
    } catch (error) {
      // Shown on the target's own row; the gateway stored nothing for it.
      outcome.problems.set(key, reason(error));
    }
  }
  return outcome;
}
