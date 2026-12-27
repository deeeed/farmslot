// First output of the trials whose change is supplied: a proof's evidence or a review's findings.
import {
  type EvalBlindTrial,
  isRecord,
  type Run,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';

import { type BlindGitSpec, gitSpec } from './blind-git.js';
import { proofBundleRefFromProofJson } from './proof-bundle-ref.js';
import { freezeProofOutput, readProofOutput } from './proof-output.js';
import { freezeReviewOutput, readReviewOutput } from './review-output.js';
import { suppliedSource } from './trial-policy.js';

type FirstOutput = NonNullable<EvalBlindTrial['firstOutput']>;
type SuppliedPackages = Pick<FirstOutput, 'proofPackage' | 'reviewPackage'>;

/** The slot Git of a trial. A review supplies its change the way a proof does. */
export function trialGitSpec(...args: Parameters<typeof gitSpec>): BlindGitSpec {
  const [, , blind] = args;
  const source = suppliedSource(blind);
  return { ...gitSpec(...args), ...(source ? { proof: source } : {}) };
}

function pinBundle(firstOutput: FirstOutput, bundle: RunArtifactBundleRef | undefined): void {
  if (bundle) firstOutput.artifactBundle = bundle;
}

/** Freezes the supplied trial's answer; resolves to why it cannot be scored, if so. */
export async function freezeSuppliedOutput(
  run: Run,
  firstOutput: FirstOutput,
  diffText: string,
): Promise<string | undefined> {
  const blind = run.engineState?.evalExperiment?.blind;
  if (blind?.reviewInput) return freezeReviewOutput(run, firstOutput, diffText);
  if (!blind?.proof) return undefined;
  firstOutput.proofPackage = await freezeProofOutput(run);
  await verifySuppliedOutput(run, firstOutput);
  return undefined;
}

/** Refuses a frozen answer whose bytes changed. */
export async function verifySuppliedOutput(run: Run, firstOutput?: FirstOutput): Promise<void> {
  const review = await readReviewOutput(run, firstOutput?.reviewPackage);
  const proof = await readProofOutput(run, firstOutput?.proofPackage);
  if (firstOutput) pinBundle(firstOutput, review?.bundle ?? proofBundleRefFromProofJson(proof));
}

function packageRef(value: unknown): { path: string; sha256: string } | undefined {
  return isRecord(value) && typeof value.path === 'string' && typeof value.sha256 === 'string'
    ? { path: value.path, sha256: value.sha256 }
    : undefined;
}

/** The frozen answers a checkpoint recorded; null when a proof checkpoint lost its own. */
export function checkpointPackages(
  blind: EvalBlindTrial,
  output: Record<string, unknown>,
): SuppliedPackages | null {
  const proofPackage = packageRef(output.proofPackage);
  const reviewPackage = packageRef(output.reviewPackage);
  if (blind.proof && !proofPackage) return null;
  return {
    ...(proofPackage ? { proofPackage } : {}),
    ...(reviewPackage ? { reviewPackage } : {}),
  };
}
