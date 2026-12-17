import type { Run, RunDecision, RunOutput } from '@farmslot/protocol';
import { OPTIONAL_RECEIPT_UNAVAILABLE, parseRunBundleMissingData } from '@farmslot/run-bundle';

/**
 * The captured entries whose bytes the retained bundle does not hold, such as media the spool
 * had no room for: the slot may still have the only copy. Files the bundle never keeps and
 * optional receipts are not losses.
 */
export function unretainedArtifacts(missingData: readonly string[]): string[] {
  return missingData.filter((entry) => {
    const { reason } = parseRunBundleMissingData(entry);
    return reason !== 'excluded' && reason !== OPTIONAL_RECEIPT_UNAVAILABLE;
  });
}

/**
 * Whether a recapture keeps an existing output review of the same output. A pending review reads
 * its own bundle, so when the last capture lost output (a retry replaced a bundle missing its
 * media), a recapture into another bundle renews it. A closed review is kept.
 */
export function keepsOutputReview(run: Run, output: RunOutput, decision: RunDecision): boolean {
  if (decision.resolvedAt) return decision.resolvedAction === 'close-run';
  return (
    !unretainedArtifacts(run.output?.retentionMissingData ?? []).length ||
    decision.payload?.kind !== 'output-review' ||
    decision.payload.artifactBundle?.bundleDigest === output.artifactBundle?.bundleDigest
  );
}
