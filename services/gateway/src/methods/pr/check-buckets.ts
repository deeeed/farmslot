// GitHub's check states as `gh pr checks` buckets.
import type { GqlCheckRun, GqlStatusContext } from './raw-cache.js';

// CheckRun.conclusion / .status → `gh pr checks --json bucket` value.
// Pending checks have no conclusion yet (status != COMPLETED).
export function checkRunBucket(node: GqlCheckRun): string {
  if (node.status && node.status !== 'COMPLETED') return 'pending';
  switch (node.conclusion) {
    case 'SUCCESS':
      return 'pass';
    case 'FAILURE':
    case 'STARTUP_FAILURE':
    case 'TIMED_OUT':
    case 'ACTION_REQUIRED':
      return 'fail';
    case 'CANCELLED':
      return 'cancel';
    case 'NEUTRAL':
    case 'SKIPPED':
    case 'STALE':
      return 'skipping';
    default:
      return 'pending';
  }
}

// Legacy StatusContext (pre-CheckRun) state → bucket.
export function statusContextBucket(node: GqlStatusContext): string {
  switch (node.state) {
    case 'SUCCESS':
      return 'pass';
    case 'FAILURE':
    case 'ERROR':
      return 'fail';
    case 'PENDING':
    case 'EXPECTED':
      return 'pending';
    default:
      return 'pending';
  }
}
