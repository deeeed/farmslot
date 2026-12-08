import type { ReviewAttempt, ReviewIssue } from '@farmslot/protocol';

import { blockingReviewFindings } from '../approval-policy.js';

function trailingIssueAttempts(attempts: readonly ReviewAttempt[]): ReviewAttempt[] {
  const trailing: ReviewAttempt[] = [];
  for (let i = attempts.length - 1; i >= 0; i--) {
    const attempt = attempts[i]!;
    if (attempt.verdict === 'pass') break;
    if (attempt.verdict === 'issues' && (attempt.issues?.length ?? 0) > 0) {
      trailing.push(attempt);
    }
  }
  return trailing.reverse();
}

function normalizeIssueFile(file: string): string {
  return file.trim().replace(/^\.\//, '').replaceAll('\\', '/');
}

function blockingFiles(attempt: ReviewAttempt): Set<string> {
  const files = new Set<string>();
  for (const issue of blockingReviewFindings(attempt.issues ?? [])) {
    const normalized = normalizeIssueFile(issue.file);
    if (normalized) files.add(normalized);
  }
  return files;
}

function areDisjoint(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const entry of left) {
    if (right.has(entry)) return false;
  }
  return true;
}

function issueFingerprint(issue: ReviewIssue): string {
  const file = normalizeIssueFile(issue.file);
  const line = typeof issue.line === 'number' && Number.isSafeInteger(issue.line) ? issue.line : '';
  const severity = (issue.severity ?? 'major').trim().toLowerCase();
  const description = issue.description.trim().replace(/\s+/g, ' ');
  return JSON.stringify([file, line, severity, description]);
}

function findingFingerprintSet(attempt: ReviewAttempt): Set<string> {
  return new Set((attempt.issues ?? []).map(issueFingerprint));
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size || left.size === 0) return false;
  for (const entry of left) {
    if (!right.has(entry)) return false;
  }
  return true;
}

function formatFiles(files: ReadonlySet<string>): string {
  return [...files].sort().join(', ');
}

/**
 * Detects non-converging review retry loops after at least 3 consecutive `issues`
 * attempts (initial review + 2 completed fix/re-review passes):
 * 1. Moving-goalpost churn: 3 consecutive rounds with pairwise-disjoint blocking files.
 * 2. Stuck-identical-findings oscillation: the last 2 rounds report the exact same
 *    normalized `(file, line, severity, description)` set despite a fix pass in between.
 */
export function reviewLoopChurnReason(attempts: readonly ReviewAttempt[]): string | undefined {
  const issueAttempts = trailingIssueAttempts(attempts);
  if (issueAttempts.length < 3) return undefined;
  const [a1, a2, a3] = issueAttempts.slice(-3) as [ReviewAttempt, ReviewAttempt, ReviewAttempt];

  const f1 = blockingFiles(a1);
  const f2 = blockingFiles(a2);
  const f3 = blockingFiles(a3);
  if (
    f1.size > 0 &&
    f2.size > 0 &&
    f3.size > 0 &&
    areDisjoint(f1, f2) &&
    areDisjoint(f2, f3) &&
    areDisjoint(f1, f3)
  ) {
    return (
      `Review loop stalled on moving-goalpost findings across 3 consecutive rounds ` +
      `(${formatFiles(f1)} -> ${formatFiles(f2)} -> ${formatFiles(f3)}); ` +
      `automatic retries paused so an operator can review or choose Continue Fixing.`
    );
  }

  const fp2 = findingFingerprintSet(a2);
  const fp3 = findingFingerprintSet(a3);
  if (sameStringSet(fp2, fp3)) {
    return (
      `Review loop stalled: consecutive fix passes did not change the ${fp3.size} reported finding(s); ` +
      `automatic retries paused so an operator can review or choose Continue Fixing.`
    );
  }

  return undefined;
}
