import {
  type EvalDatasetCase,
  type EvalDatasetCaseFields,
  type EvalDatasetSummary,
  isEvalStoreId,
} from '../contracts/eval-datasets.js';
import type { EvalDatasetManifest, EvalMetadata } from '../contracts/evals.js';
import type { RunStatus } from '../contracts/index.js';
import type { EvalCaseReference } from '../evals/case-provenance.js';

import { Methods } from './registry.js';

export const EvalDatasetMethods = {
  create: Methods.EVAL_DATASET_CREATE,
  update: Methods.EVAL_DATASET_UPDATE,
  get: Methods.EVAL_DATASET_GET,
  list: Methods.EVAL_DATASET_LIST,
  caseUpsert: Methods.EVAL_DATASET_CASE_UPSERT,
  archivePurge: Methods.EVAL_ARCHIVE_PURGE,
} as const;

export interface EvalDatasetCreateParams {
  project: string;
  label: string;
  /** Generated when omitted. An id that exists is refused. */
  datasetId?: string;
  description?: string;
  /** Operator-only; normalized like run tags. */
  tags?: string[];
  metadata?: EvalMetadata;
  /** Stored cases of the same project to start the dataset with. */
  caseIds?: string[];
}
export interface EvalDatasetCreateResult {
  dataset: EvalDatasetManifest;
}

/** Changes the named fields of a stored dataset and keeps the omitted ones. */
export interface EvalDatasetUpdateParams {
  datasetId: string;
  label?: string;
  /** Empty text removes it. */
  description?: string;
  /** Replaces every tag; `[]` removes them. */
  tags?: string[];
}
export interface EvalDatasetUpdateResult {
  dataset: EvalDatasetManifest;
}

export interface EvalDatasetGetParams {
  datasetId: string;
}
export interface EvalDatasetGetResult {
  dataset: EvalDatasetManifest;
  /** The stored case behind each dataset item, in item order. */
  cases: EvalDatasetCase[];
  /**
   * Operator-only: what each case's reference package records of the original change, by case id.
   * Kept beside the cases so that neither a launch nor an upsert of one can carry it along.
   */
  references?: Record<string, EvalCaseReference>;
}

export interface EvalDatasetListParams {
  project?: string;
  /** Also returns the cases of every listed dataset, which saves one `eval.dataset.get` for each. */
  includeCases?: boolean;
}
export interface EvalDatasetListEntry extends EvalDatasetSummary {
  /**
   * The same cases, in the same order, as `eval.dataset.get`. Present only when `includeCases` is
   * set; a gateway from before that parameter ignores it, so a client then reads each dataset.
   * The operator-only `references` stay with `eval.dataset.get`.
   */
  cases?: EvalDatasetCase[];
}
export interface EvalDatasetListResult {
  datasets: EvalDatasetListEntry[];
}

export type EvalDatasetCaseInput = EvalDatasetCaseFields & {
  /** Omit it to reuse the stored case with the same project, profile, source and objective. */
  caseId?: string;
  /** SHA-256 of `problemStatement` when omitted. A stored case's objective never changes. */
  objectiveHash?: string;
};

/**
 * A stored case by its id alone, as it stands when the write runs. An edit of its tags or metadata
 * names it this way, so an older copy of the other fields never goes back over newer ones.
 */
export interface EvalDatasetCaseRef {
  caseId: string;
}

export function isEvalDatasetCaseRef(value: unknown): value is EvalDatasetCaseRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    'caseId' in value &&
    Object.keys(value).length === 1 &&
    isEvalStoreId(value.caseId)
  );
}

export interface EvalDatasetCaseUpsertParams {
  datasetId: string;
  case: EvalDatasetCaseInput | EvalDatasetCaseRef;
  /**
   * Metadata keys to change, leaving the others as stored; empty text removes a key. Unlike
   * `case.metadata`, which replaces the whole, two edits at once both last.
   */
  metadataPatch?: Record<string, string>;
  /**
   * Replaces the tags of the case, before any in `case.tags`; `[]` removes them. Omitted in both
   * places, the stored tags stay.
   */
  tags?: string[];
}
export interface EvalDatasetCaseUpsertResult {
  dataset: EvalDatasetManifest;
  case: EvalDatasetCase;
  /** `reused`: a case another dataset stored was added to this one. */
  outcome: 'created' | 'reused' | 'updated';
}

/** Archived eval runs with one of these outcomes can be purged; a `done` run never can. */
export const EVAL_ARCHIVE_PURGE_STATUSES = ['failed', 'cancelled', 'blocked'] as const;

export interface EvalArchivePurgeParams {
  /** Omitted or false only reports what would be deleted. */
  execute?: boolean;
  project?: string;
  /** Limits the purge to these runs. */
  runIds?: string[];
}
export interface EvalArchivePurgeEntry {
  runId: string;
  project: string;
  status: RunStatus;
  archivedAt?: string;
  /** The record was deleted, but its decision history or session copy could not be. */
  cleanupError?: string;
}
export interface EvalArchivePurgeResult {
  executed: boolean;
  /** Eligible runs: deleted when `executed`, otherwise what an execution would delete. */
  runs: EvalArchivePurgeEntry[];
  /** Runs left alone because their record changed, is live or could not be deleted. */
  skipped: Array<{ runId: string; reason: string }>;
}
