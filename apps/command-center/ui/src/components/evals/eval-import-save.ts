// Saves past live trials as dataset cases. Each target ends with its own outcome, so one that
// cannot be stored neither stops the others nor disappears.
import {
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
  type EvalImportTarget,
} from './eval-import-model.js';

/** Trial records read at once. Each names a whole package, so a long selection is not one burst. */
const READS = 4;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readCase(target: EvalImportTarget): Promise<EvalImportCase> {
  let first: EvalImportCase | undefined;
  // An older experiment on the same target may hold the text the newest one lacks.
  for (const { id } of evalImportSources(target)) {
    let found: EvalImportCase;
    try {
      const { experimentManifest } = await readStored(
        resourceQuery<EvalTrialResultGetResult>(Methods.EVAL_TRIAL_RESULT_GET, { runId: id }),
      );
      found = evalImportCase(experimentManifest?.case, target.title);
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
  /** Why a target was not stored, by its key. */
  problems: Map<string, string>;
}

export async function saveEvalImport(
  targets: readonly EvalImportTarget[],
  destination: EvalImportDestination,
  progress: (text: string) => void,
): Promise<EvalImportOutcome> {
  const outcome: EvalImportOutcome = {
    datasetId: destination.datasetId,
    saved: [],
    problems: new Map(),
  };
  const ready: { key: string; fields: EvalDatasetCaseUpsertParams['case'] }[] = [];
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
      if (fields) ready.push({ key: target.key, fields });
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
  for (const [index, { key, fields }] of ready.entries()) {
    progress(`Saving case ${index + 1} of ${ready.length}…`);
    const params: EvalDatasetCaseUpsertParams = { datasetId: outcome.datasetId, case: fields };
    try {
      await gateway.request<EvalDatasetCaseUpsertResult>(Methods.EVAL_DATASET_CASE_UPSERT, params);
      outcome.saved.push(key);
    } catch (error) {
      // Shown on the target's own row; the gateway stored nothing for it.
      outcome.problems.set(key, reason(error));
    }
  }
  return outcome;
}
