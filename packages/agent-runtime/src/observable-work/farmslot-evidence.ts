import { createHash } from 'node:crypto';
import path from 'node:path';

import {
  assertEvidenceReviewBundle,
  canonicalEvidenceBundleJson,
  EVIDENCE_REVIEW_BUDGETS,
  evidenceBundleBlobs,
  type EvidenceReviewBundle,
} from '@farmslot/protocol';

import { ObservableWorkError } from './errors.js';
import { readRegularFile } from './files.js';
import { isJsonObject } from './json.js';
import type {
  ByteIntegrity,
  ExecutionOutcome,
  ProofResolver,
  ProofTarget,
  TargetMatch,
} from './proof.js';

// Observable Work Spec v1 §10.4: the ADR-082 evidence bundle as a proof format.

export const FARMSLOT_EVIDENCE_FORMAT = 'io.farmslot.evidence-review-bundle.v1';
const MAX_BLOBS = 2_000;
const FULL_REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The recipe runner's own result, bound to one bundle, run and subject. */
export interface EvidenceRunResult {
  digest: string;
  runId: string;
  repo: string;
  headSha: string;
  runPassed: boolean;
}

export interface EvidenceResolverOptions {
  /** Holds `bundles/<hex>/bundle.json` and `blobs/sha256/<hex>`. */
  store: string;
  /** A run result the caller trusts. Nothing inside the store is read as one. */
  runResult?: unknown;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface Loaded {
  byteIntegrity: ByteIntegrity;
  reason?: string;
  bundle?: EvidenceReviewBundle;
}

/** The bytes, or why there are none. `label` names the file: reasons never show a local path. */
function readStored(directory: string, name: string, limit: number, label = name): Buffer | string {
  try {
    return readRegularFile(directory, name, limit, label) ?? `${label} is missing`;
  } catch (error) {
    // Unreadable or oversized evidence is an unverified result, not a failed command.
    if (error instanceof ObservableWorkError) return error.message;
    throw error;
  }
}

function loadManifest(store: string, hex: string): Loaded {
  const bytes = readStored(
    path.join(store, 'bundles', hex),
    'bundle.json',
    EVIDENCE_REVIEW_BUDGETS.bundleBytes,
  );
  if (typeof bytes === 'string') return { byteIntegrity: 'unresolved', reason: bytes };
  if (sha256(bytes) !== hex)
    return { byteIntegrity: 'mismatch', reason: 'bundle.json does not match its digest' };
  try {
    const bundle: unknown = JSON.parse(bytes.toString('utf8'));
    assertEvidenceReviewBundle(bundle);
    // Only canonical bytes are the bundle's identity; this also refuses duplicate keys.
    if (!Buffer.from(canonicalEvidenceBundleJson(bundle)).equals(bytes))
      return { byteIntegrity: 'unresolved', reason: 'bundle.json is not canonical' };
    return { byteIntegrity: 'verified', bundle };
  } catch (error) {
    // A JSON error quotes the bytes it stopped at, which can hold anything.
    if (error instanceof SyntaxError)
      return { byteIntegrity: 'unresolved', reason: 'bundle.json is not JSON' };
    const reason = error instanceof Error ? error.message : String(error);
    return { byteIntegrity: 'unresolved', reason: `bundle.json is not valid: ${reason}` };
  }
}

function checkBlobs(store: string, bundle: EvidenceReviewBundle): Loaded {
  const refs = evidenceBundleBlobs(bundle);
  const manifest = Buffer.byteLength(canonicalEvidenceBundleJson(bundle));
  const total = refs.reduce((sum, ref) => sum + ref.bytes, manifest);
  if (refs.length > MAX_BLOBS || total > EVIDENCE_REVIEW_BUDGETS.bundleBytes)
    return { byteIntegrity: 'unresolved', reason: 'the evidence exceeds its budget', bundle };
  const directory = path.join(store, 'blobs', 'sha256');
  for (const ref of refs) {
    const bytes = readStored(directory, ref.sha256, ref.bytes, `blob ${ref.sha256}`);
    if (typeof bytes === 'string') return { byteIntegrity: 'unresolved', reason: bytes, bundle };
    if (bytes.byteLength !== ref.bytes || sha256(bytes) !== ref.sha256)
      return {
        byteIntegrity: 'mismatch',
        reason: `blob ${ref.sha256} does not match its digest`,
        bundle,
      };
  }
  return { byteIntegrity: 'verified', bundle };
}

function compareTarget(
  bundle: EvidenceReviewBundle | undefined,
  target: ProofTarget | undefined,
): { targetMatch: TargetMatch; reason?: string } {
  if (!bundle) return { targetMatch: 'unknown' };
  if (!target) return { targetMatch: 'unknown', reason: 'no target was selected' };
  if (!FULL_REVISION.test(target.revision))
    return { targetMatch: 'unknown', reason: 'the target revision is not a full commit hash' };
  if (bundle.repo.name === target.repo && bundle.repo.headSha === target.revision)
    return { targetMatch: 'match' };
  return {
    targetMatch: 'mismatch',
    reason: `the evidence is for ${bundle.repo.name}@${bundle.repo.headSha}`,
  };
}

const isRunResult = (value: unknown): value is EvidenceRunResult =>
  isJsonObject(value) &&
  ['digest', 'runId', 'repo', 'headSha'].every((key) => typeof value[key] === 'string') &&
  typeof value.runPassed === 'boolean';

function readOutcome(
  bundle: EvidenceReviewBundle | undefined,
  digest: string,
  result: unknown,
): { executionOutcome: ExecutionOutcome; reason?: string } {
  const unverified = (reason: string) => ({ executionOutcome: 'unverified' as const, reason });
  if (result === undefined) return unverified('no trusted run result was given');
  if (!isRunResult(result)) return unverified('the run result is not valid');
  if (!bundle || result.digest !== digest)
    return unverified('the run result is for other evidence');
  if (
    result.runId !== bundle.run.id ||
    result.repo !== bundle.repo.name ||
    result.headSha !== bundle.repo.headSha
  )
    return unverified('the run result is for another run or revision');
  if (!result.runPassed) return { executionOutcome: 'failed', reason: 'the run failed' };
  const failed = bundle.criteria.find((criterion) => criterion.verdict === 'failed');
  return failed
    ? { executionOutcome: 'failed', reason: `criterion ${failed.id} failed` }
    : { executionOutcome: 'passed' };
}

export function farmslotEvidenceResolver(options: EvidenceResolverOptions): ProofResolver {
  return (digest, target) => {
    const manifest = loadManifest(options.store, digest.slice('sha256:'.length));
    const bytes = manifest.bundle ? checkBlobs(options.store, manifest.bundle) : manifest;
    const subject = compareTarget(manifest.bundle, target);
    const outcome = readOutcome(manifest.bundle, digest, options.runResult);
    return {
      byteIntegrity: bytes.byteIntegrity,
      targetMatch: subject.targetMatch,
      executionOutcome: outcome.executionOutcome,
      reasons: [bytes.reason, subject.reason, outcome.reason].filter(
        (reason) => reason !== undefined,
      ),
    };
  };
}
