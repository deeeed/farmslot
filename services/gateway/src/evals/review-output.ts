// A review trial's answer: its report and line comments, frozen before any judge reads them.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  EVAL_REVIEW_COMMENTS,
  EVAL_REVIEW_REPORT,
  type EvalBlindTrial,
  type EvalReviewOutputSummary,
  isRecord,
  type ReviewLineComment,
  type Run,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';

import { parseSkillReviewLineComments } from '../review-workspaces/line-comments.js';
import { readOptionalRetainedRunText } from '../run-completion/retained-artifacts.js';
import { atomicWriteTextFile, sha256Text } from '../run-engine/diff-artifact-utils.js';

import { isRunArtifactBundleRef } from './proof-bundle-ref.js';

type FirstOutput = NonNullable<EvalBlindTrial['firstOutput']>;

export interface EvalReviewOutput {
  report: string;
  comments: ReviewLineComment[];
  /** The retained capture both files were read from. */
  bundle?: RunArtifactBundleRef;
}

/** Keeps a path inside the checkout, as the review workspace does. */
const within = (root: string, candidate: string) => {
  const relative = path.posix.relative(root, path.posix.join(root, candidate));
  return relative !== '..' && !relative.startsWith('../');
};

/** Reads the two artifacts; throws the reason when they are not a usable review. */
export function parseEvalReviewOutput(
  report: string | undefined,
  comments: string | undefined,
): EvalReviewOutput {
  if (!report?.trim()) throw new Error(`The reviewer left no ${EVAL_REVIEW_REPORT}.`);
  if (comments === undefined) throw new Error(`The reviewer left no ${EVAL_REVIEW_COMMENTS}.`);
  const invalid = (message: string) => new Error(`${EVAL_REVIEW_COMMENTS} is invalid: ${message}`);
  let value: unknown;
  try {
    value = JSON.parse(comments);
  } catch (error) {
    throw invalid((error as Error).message);
  }
  return { report, comments: parseSkillReviewLineComments(value, within, invalid) };
}

/** The retained capture is the worker's output; a run without one is read from its mirror. */
async function readOutputFile(
  run: Run,
  file: string,
  bundle: RunArtifactBundleRef | undefined,
): Promise<string | undefined> {
  if (bundle) return readOptionalRetainedRunText(run, file, bundle);
  if (!run.taskFile) return undefined;
  try {
    return await readFile(path.join(path.dirname(run.taskFile), file), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Freezes a review's answer into its first output; resolves to why it cannot be scored, if so. */
export async function freezeReviewOutput(
  run: Run,
  firstOutput: FirstOutput,
  diffText: string,
): Promise<string | undefined> {
  const link = run.engineState?.evalExperiment;
  const { reviewInput, baseSha } = link?.blind ?? {};
  if (!link || !reviewInput) throw new Error('The run is not a review trial.');
  if (diffText || firstOutput.headSha !== baseSha)
    return 'The reviewer changed the checkout it was asked to read.';
  const bundle = run.output?.artifactBundle ?? run.artifactBundle;
  let output: EvalReviewOutput;
  try {
    output = parseEvalReviewOutput(
      await readOutputFile(run, EVAL_REVIEW_REPORT, bundle),
      await readOutputFile(run, EVAL_REVIEW_COMMENTS, bundle),
    );
  } catch (error) {
    // An unusable answer is the trial's result: it is recorded as invalid with this reason.
    return (error as Error).message;
  }
  const text = JSON.stringify({ version: 1, runId: run.id, reviewInput, ...output, bundle });
  const file = path.join(path.dirname(link.packagePath), 'first-output.review.json');
  await atomicWriteTextFile(file, text);
  firstOutput.reviewPackage = { path: file, sha256: sha256Text(text) };
  if (bundle) firstOutput.artifactBundle = bundle;
  return undefined;
}

/** The frozen answer, refused when its bytes or the change it reviewed differ. */
export async function readReviewOutput(
  run: Run,
  frozen = run.engineState?.evalExperiment?.blind?.firstOutput?.reviewPackage,
): Promise<EvalReviewOutput | undefined> {
  const reviewInput = run.engineState?.evalExperiment?.blind?.reviewInput;
  if (!reviewInput || !frozen) return undefined;
  const text = await readFile(frozen.path, 'utf8');
  const value: unknown = JSON.parse(text);
  if (
    sha256Text(text) !== frozen.sha256 ||
    !isRecord(value) ||
    value.version !== 1 ||
    value.runId !== run.id ||
    !isDeepStrictEqual(value.reviewInput, reviewInput) ||
    typeof value.report !== 'string'
  )
    throw new Error('Frozen review output or the change it reviewed was altered');
  const { bundle } = value;
  if (bundle !== undefined && !isRunArtifactBundleRef(bundle))
    throw new Error('Frozen review bundle reference is invalid');
  return {
    ...parseEvalReviewOutput(value.report, JSON.stringify({ comments: value.comments })),
    ...(bundle ? { bundle } : {}),
  };
}

/** What the scorecard counts; empty for a trial that left no usable review. */
export async function reviewOutputRecord(
  run: Run,
): Promise<{ reviewOutput?: EvalReviewOutputSummary }> {
  const frozen = run.engineState?.evalExperiment?.blind?.firstOutput?.reviewPackage;
  const output = await readReviewOutput(run, frozen);
  if (!frozen || !output) return {};
  const severities: Record<string, number> = {};
  for (const { severity } of output.comments) {
    const name = severity.trim().toLowerCase() || 'unspecified';
    severities[name] = (severities[name] ?? 0) + 1;
  }
  return {
    reviewOutput: { sha256: frozen.sha256, findings: output.comments.length, severities },
  };
}
