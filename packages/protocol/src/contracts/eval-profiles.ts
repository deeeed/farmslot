// What an eval case asks of its trials, and the frozen input the proof and review profiles carry.
import { isRecord as isPlainRecord } from '../recipe/common.js';

import { type EvalProofSource, isEvalProofSource } from './eval-proof.js';
import { isEvalReviewInput, isEvalReviewOutputSummary } from './eval-review.js';
import {
  type ExecutionTemplateReference,
  isExecutionTemplateReference,
} from './execution-templates.js';
import { type QaProfileSelection, validateQaConfig } from './qa.js';
import type { FlowType } from './runs.js';

export type EvalTaskProfile = 'fix-bug' | 'dev' | 'proof' | 'review';

/**
 * A review trial runs as `dev`: the `review-pr` flow is bound to a pull request, its publication
 * and its comments, all of which a blind reviewer must not see.
 */
export function evalTaskProfileFlow(profile: EvalTaskProfile): FlowType {
  if (profile === 'proof') return 'qa';
  return profile === 'review' ? 'dev' : profile;
}

/** Frozen proof input; the implementation is supplied, not the candidate answer. */
export interface EvalProofInput {
  version: 1;
  source: EvalProofSource;
  acceptanceCriteria: string[];
  qa: QaProfileSelection;
  executionTemplate: ExecutionTemplateReference;
}

export function isEvalProofInput(value: unknown): value is EvalProofInput {
  if (!isPlainRecord(value) || value.version !== 1 || !isEvalProofSource(value.source))
    return false;
  if (
    !Array.isArray(value.acceptanceCriteria) ||
    value.acceptanceCriteria.length === 0 ||
    value.acceptanceCriteria.some((item) => typeof item !== 'string' || !item.trim())
  )
    return false;
  if (
    !isPlainRecord(value.qa) ||
    !isPlainRecord(value.qa.profile) ||
    !isPlainRecord(value.qa.inputs) ||
    !isExecutionTemplateReference(value.executionTemplate)
  )
    return false;
  try {
    validateQaConfig({ profiles: [value.qa.profile] });
    validateQaConfig({ profiles: [{ ...value.qa.profile, inputs: value.qa.inputs }] });
  } catch {
    // Invalid frozen input is rejected by the wire validator, not normalized.
    return false;
  }
  return value.qa.profile.template_id === value.executionTemplate.id;
}

export function isEvalTaskProfile(value: unknown): value is EvalTaskProfile {
  return value === 'fix-bug' || value === 'dev' || value === 'proof' || value === 'review';
}

/** A proof or review record carries its own frozen input; the other profiles carry neither. */
export function hasEvalProfileInput(value: Record<string, unknown>): boolean {
  return (
    (value.taskProfile === 'proof' ? isEvalProofInput(value.proof) : value.proof == null) &&
    (value.taskProfile === 'review'
      ? isEvalReviewInput(value.reviewInput)
      : value.reviewInput == null && value.reviewOutput == null) &&
    (value.reviewOutput == null || isEvalReviewOutputSummary(value.reviewOutput))
  );
}
