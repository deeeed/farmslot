// eval-datasets.ts — eval.dataset.* RPC handlers
import {
  evalCaseProvenanceProblem,
  type EvalDatasetCaseUpsertParams,
  type EvalDatasetCaseUpsertResult,
  type EvalDatasetCreateParams,
  type EvalDatasetCreateResult,
  type EvalDatasetGetParams,
  type EvalDatasetGetResult,
  type EvalDatasetListParams,
  type EvalDatasetListResult,
  evalReviewRangeProblem,
  isEvalDatasetCaseFields,
  isRecord,
  withEvalCaseProvenance,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { evalCaseReferences } from '../evals/case-references.js';
import { evalDatasetStore } from '../evals/dataset-store.js';

function invalid(message: string): never {
  throw new GatewayMethodError('EVAL_DATASET_INVALID', message);
}

const isText = (value: unknown) => typeof value === 'string' && value.trim().length > 0;

export async function evalDatasetCreate(
  params: EvalDatasetCreateParams,
): Promise<EvalDatasetCreateResult> {
  if (!isText(params?.project) || !isText(params.label))
    invalid('eval.dataset.create needs a project and a label');
  if (params.caseIds !== undefined && !Array.isArray(params.caseIds))
    invalid('caseIds must be an array of stored case ids');
  return { dataset: await evalDatasetStore().create(params) };
}

export async function evalDatasetGet(params: EvalDatasetGetParams): Promise<EvalDatasetGetResult> {
  const result = await evalDatasetStore().get(params?.datasetId);
  const references = await evalCaseReferences(result.cases);
  return { ...result, ...(Object.keys(references).length ? { references } : {}) };
}

export async function evalDatasetList(
  params: EvalDatasetListParams | undefined,
): Promise<EvalDatasetListResult> {
  return { datasets: await evalDatasetStore().list(params?.project) };
}

export async function evalDatasetCaseUpsert(
  params: EvalDatasetCaseUpsertParams,
): Promise<EvalDatasetCaseUpsertResult> {
  const input: unknown = params?.case;
  if (isRecord(input) && input.taskProfile === 'review') {
    const problem = evalReviewRangeProblem(input);
    if (problem) invalid(problem);
  }
  if (!isEvalDatasetCaseFields(input))
    invalid('eval.dataset.case.upsert needs a case with a valid source and taskProfile');
  const patch: unknown = params.metadataPatch;
  if (
    patch !== undefined &&
    !(isRecord(patch) && Object.values(patch).every((value) => typeof value === 'string'))
  )
    invalid('metadataPatch must hold text by metadata key; empty text removes a key');
  const provenance =
    evalCaseProvenanceProblem(input.metadata) ??
    evalCaseProvenanceProblem(withEvalCaseProvenance({}, params.metadataPatch ?? {}));
  if (provenance) invalid(provenance);
  const { objectiveHash } = params.case;
  if (objectiveHash !== undefined && !isText(objectiveHash))
    invalid('objectiveHash must be text when it is given');
  return evalDatasetStore().upsertCase(params);
}
