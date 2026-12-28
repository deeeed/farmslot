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
  type EvalDatasetUpdateParams,
  type EvalDatasetUpdateResult,
  evalReviewRangeProblem,
  isEvalDatasetCaseFields,
  isEvalDatasetCaseRef,
  isEvalTags,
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

function checkTags(tags: unknown): void {
  if (!isEvalTags(tags)) invalid('tags must be an array of text');
}

export async function evalDatasetCreate(
  params: EvalDatasetCreateParams,
): Promise<EvalDatasetCreateResult> {
  if (!isText(params?.project) || !isText(params.label))
    invalid('eval.dataset.create needs a project and a label');
  if (params.caseIds !== undefined && !Array.isArray(params.caseIds))
    invalid('caseIds must be an array of stored case ids');
  checkTags(params.tags);
  return { dataset: await evalDatasetStore().create(params) };
}

export async function evalDatasetUpdate(
  params: EvalDatasetUpdateParams,
): Promise<EvalDatasetUpdateResult> {
  const { datasetId, label, description, tags } = params ?? {};
  if (label === undefined && description === undefined && tags === undefined)
    invalid('eval.dataset.update needs a label, a description or tags to change');
  if (label !== undefined && !isText(label)) invalid('label must be text when it is given');
  if (description !== undefined && typeof description !== 'string')
    invalid('description must be text; empty text removes it');
  checkTags(tags);
  return { dataset: await evalDatasetStore().update({ datasetId, label, description, tags }) };
}

export async function evalDatasetGet(params: EvalDatasetGetParams): Promise<EvalDatasetGetResult> {
  const result = await evalDatasetStore().get(params?.datasetId);
  const references = await evalCaseReferences(result.cases);
  return { ...result, ...(Object.keys(references).length ? { references } : {}) };
}

export async function evalDatasetList(
  params: EvalDatasetListParams | undefined,
): Promise<EvalDatasetListResult> {
  const { project, includeCases } = params ?? {};
  if (includeCases !== undefined && typeof includeCases !== 'boolean')
    invalid('includeCases must be true or false when it is given');
  return { datasets: await evalDatasetStore().list(project, includeCases) };
}

function checkCaseInput(input: unknown): void {
  if (isRecord(input) && input.taskProfile === 'review') {
    const problem = evalReviewRangeProblem(input);
    if (problem) invalid(problem);
  }
  if (isRecord(input)) checkTags(input.tags);
  if (!isEvalDatasetCaseFields(input))
    invalid(
      'eval.dataset.case.upsert needs a case with a valid source and taskProfile, or only the caseId of a stored one',
    );
  const provenance = evalCaseProvenanceProblem(input.metadata);
  if (provenance) invalid(provenance);
  const objectiveHash = 'objectiveHash' in input ? input.objectiveHash : undefined;
  if (objectiveHash !== undefined && !isText(objectiveHash))
    invalid('objectiveHash must be text when it is given');
}

export async function evalDatasetCaseUpsert(
  params: EvalDatasetCaseUpsertParams,
): Promise<EvalDatasetCaseUpsertResult> {
  if (!isEvalDatasetCaseRef(params?.case)) checkCaseInput(params?.case);
  checkTags(params.tags);
  const patch: unknown = params.metadataPatch;
  if (
    patch !== undefined &&
    !(isRecord(patch) && Object.values(patch).every((value) => typeof value === 'string'))
  )
    invalid('metadataPatch must hold text by metadata key; empty text removes a key');
  const provenance = evalCaseProvenanceProblem(
    withEvalCaseProvenance({}, params.metadataPatch ?? {}),
  );
  if (provenance) invalid(provenance);
  return evalDatasetStore().upsertCase(params);
}
