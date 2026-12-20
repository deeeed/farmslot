import type { WorkProof } from './schema.js';

// Observable Work Spec v1 §6: three separate results. Matching bytes never establish a pass.

export type ByteIntegrity = 'verified' | 'mismatch' | 'unresolved';
export type TargetMatch = 'match' | 'mismatch' | 'unknown';
export type ExecutionOutcome = 'passed' | 'failed' | 'unverified';

/** The subject the reader selected on its own, never one taken from the snapshot. */
export interface ProofTarget {
  repo: string;
  revision: string;
}

export interface ProofChecks {
  byteIntegrity: ByteIntegrity;
  targetMatch: TargetMatch;
  executionOutcome: ExecutionOutcome;
  /** Who recorded the run result the outcome rests on, when the format tells them apart. */
  outcomeSource?: string;
  reasons: string[];
}

export interface ProofReport extends ProofChecks {
  /** True only for verified + match + passed. */
  verifiedPass: boolean;
  /** The weakest result in words. */
  summary: string;
}

/** Reads one evidence format from locally configured storage. It never fetches a URL. */
export type ProofResolver = (digest: string, target: ProofTarget | undefined) => ProofChecks;
export type ProofResolverRegistry = ReadonlyMap<string, ProofResolver>;

export function summarizeProof(checks: ProofChecks): string {
  if (checks.executionOutcome === 'failed') return 'run failed';
  if (checks.byteIntegrity === 'mismatch') return 'bytes do not match';
  if (checks.byteIntegrity === 'unresolved') return 'unverified';
  if (checks.targetMatch === 'mismatch') return 'target moved';
  if (checks.targetMatch === 'unknown') return 'bytes verified · target unknown';
  return checks.executionOutcome === 'passed'
    ? 'verified, passed'
    : 'bytes verified · outcome unverified';
}

export function verifyWorkProof(
  proof: WorkProof | undefined,
  registry: ProofResolverRegistry,
  target?: ProofTarget,
): ProofReport {
  const resolver = proof && registry.get(proof.format);
  const checks: ProofChecks = resolver
    ? resolver(proof.digest, target)
    : {
        byteIntegrity: 'unresolved',
        targetMatch: 'unknown',
        executionOutcome: 'unverified',
        reasons: [
          proof ? `no local resolver is configured for ${proof.format}` : 'the unit has no proof',
        ],
      };
  return {
    ...checks,
    verifiedPass:
      checks.byteIntegrity === 'verified' &&
      checks.targetMatch === 'match' &&
      checks.executionOutcome === 'passed',
    summary: summarizeProof(checks),
  };
}
