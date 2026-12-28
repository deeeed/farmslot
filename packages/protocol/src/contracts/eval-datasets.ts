import { type EvalPromptOrigin, isEvalPromptOrigin } from './eval-rerun.js';
import { type EvalReviewRange, hasEvalReviewRange } from './eval-review.js';
import {
  type CandidateStrategy,
  type EvalCase,
  type EvalDatasetManifest,
  isCandidateStrategy,
  isEvalMetadata,
  isEvalPackageSource,
  isEvalProofInput,
  isEvalTags,
  isEvalTaskProfile,
} from './evals.js';

type ReferencePackageField = 'referencePackageId' | 'referencePackageHash' | 'referencePackagePath';

/** Case facts a caller supplies. A live ticket has no reference package yet. */
export interface EvalDatasetCaseFields
  extends
    Omit<EvalCase, 'caseId' | 'objectiveHash' | 'reviewInput' | ReferencePackageField>,
    Partial<Pick<EvalCase, ReferencePackageField>>,
    // A review case's pinned change. Set together, and only for that profile.
    Partial<EvalReviewRange> {
  promptOrigin?: EvalPromptOrigin;
  /** Strategies this case was given to, keyed by `candidateStrategyFingerprint`. */
  candidateStrategies?: CandidateStrategy[];
}

/** One stored case. Datasets list its `caseId`, so an edit shows in all of them. */
export interface EvalDatasetCase extends EvalDatasetCaseFields {
  version: 1;
  kind: 'eval-case';
  caseId: string;
  project: string;
  objectiveHash: string;
  createdAt: string;
  updatedAt: string;
  candidateStrategies: CandidateStrategy[];
}

/** A dataset without its items, for lists. */
export interface EvalDatasetSummary extends Omit<EvalDatasetManifest, 'items'> {
  caseCount: number;
}

/** Dataset and case ids are file names in the store. */
export function isEvalStoreId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

const isOptionalText = (value: unknown) => value == null || typeof value === 'string';

export function isEvalDatasetCaseFields(value: unknown): value is EvalDatasetCaseFields {
  if (typeof value !== 'object' || value === null) return false;
  const fields: Partial<Record<keyof EvalDatasetCaseFields, unknown>> = value;
  return (
    isEvalPackageSource(fields.source) &&
    isEvalTaskProfile(fields.taskProfile) &&
    (fields.taskProfile === 'proof' ? isEvalProofInput(fields.proof) : fields.proof == null) &&
    hasEvalReviewRange(fields.taskProfile, fields) &&
    [
      fields.problemStatement,
      fields.label,
      fields.referencePackageId,
      fields.referencePackageHash,
      fields.referencePackagePath,
    ].every(isOptionalText) &&
    isEvalTags(fields.tags) &&
    (fields.metadata == null || isEvalMetadata(fields.metadata)) &&
    (fields.promptOrigin == null || isEvalPromptOrigin(fields.promptOrigin)) &&
    (fields.candidateStrategies == null ||
      (Array.isArray(fields.candidateStrategies) &&
        fields.candidateStrategies.every(isCandidateStrategy)))
  );
}

export function isEvalDatasetCase(value: unknown): value is EvalDatasetCase {
  if (!isEvalDatasetCaseFields(value)) return false;
  const stored: EvalDatasetCaseFields & Partial<Record<keyof EvalDatasetCase, unknown>> = value;
  return (
    stored.version === 1 &&
    stored.kind === 'eval-case' &&
    isEvalStoreId(stored.caseId) &&
    [stored.project, stored.objectiveHash, stored.createdAt, stored.updatedAt].every(
      (text) => typeof text === 'string' && text.length > 0,
    ) &&
    Array.isArray(stored.candidateStrategies)
  );
}
