import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReviewAttempt, ReviewIssue } from '@farmslot/protocol';

import { reviewLoopChurnReason } from './convergence-guard.js';

function attempt(
  loopNumber: number,
  issues: ReviewIssue[],
  verdict: ReviewAttempt['verdict'] = 'issues',
): ReviewAttempt {
  return {
    mode: 'warm',
    loopNumber,
    verdict,
    unresolvedCount: verdict === 'issues' ? issues.length : 0,
    issues,
  };
}

test('reviewLoopChurnReason returns undefined below 3 consecutive issues attempts', () => {
  assert.equal(reviewLoopChurnReason([]), undefined);
  assert.equal(
    reviewLoopChurnReason([attempt(1, [{ file: 'src/a.ts', line: 1, description: 'bug' }])]),
    undefined,
  );
  assert.equal(
    reviewLoopChurnReason([
      attempt(1, [{ file: 'src/a.ts', line: 1, description: 'bug' }]),
      attempt(2, [{ file: 'src/b.ts', line: 2, description: 'other' }]),
    ]),
    undefined,
  );
  assert.equal(
    reviewLoopChurnReason([
      attempt(1, [{ file: 'src/a.ts', line: 1, description: 'same' }]),
      attempt(2, [{ file: 'src/a.ts', line: 1, description: 'same' }]),
    ]),
    undefined,
  );
  // A pass attempt resets the trailing issue streak.
  assert.equal(
    reviewLoopChurnReason([
      attempt(1, [{ file: 'src/a.ts', line: 1, description: 'old' }]),
      attempt(2, [], 'pass'),
      attempt(3, [{ file: 'src/b.ts', line: 1, description: 'same' }]),
      attempt(4, [{ file: 'src/b.ts', line: 1, description: 'same' }]),
    ]),
    undefined,
  );
});

test('reviewLoopChurnReason returns undefined when files overlap and findings evolve', () => {
  const reason = reviewLoopChurnReason([
    attempt(1, [{ file: 'src/a.ts', line: 10, severity: 'major', description: 'issue 1' }]),
    attempt(2, [
      { file: 'src/a.ts', line: 20, severity: 'major', description: 'follow-up in a' },
      { file: 'src/b.ts', line: 5, severity: 'major', description: 'issue in b' },
    ]),
    attempt(3, [{ file: 'src/b.ts', line: 8, severity: 'major', description: 'refined in b' }]),
  ]);
  assert.equal(reason, undefined);

  // Leading ./ and backslashes normalize to the same path.
  const normalized = reviewLoopChurnReason([
    attempt(1, [{ file: './src/a.ts', line: 1, description: 'first' }]),
    attempt(2, [{ file: 'src/b.ts', line: 1, description: 'second' }]),
    attempt(3, [{ file: 'src\\a.ts', line: 2, description: 'third' }]),
  ]);
  assert.equal(normalized, undefined);
});

test('reviewLoopChurnReason detects moving-goalpost churn across 3 disjoint blocking rounds', () => {
  const reason = reviewLoopChurnReason([
    attempt(1, [{ file: 'src/alpha.ts', line: 12, description: 'missing check' }]),
    attempt(2, [{ file: 'src/beta.ts', line: 4, severity: 'major', description: 'edge error' }]),
    attempt(3, [
      { file: 'src/gamma.ts', line: 9, severity: 'blocker', description: 'new concern' },
    ]),
  ]);
  assert.ok(reason);
  assert.match(reason, /moving-goalpost/i);
  assert.match(reason, /src\/alpha\.ts -> src\/beta\.ts -> src\/gamma\.ts/);
});

test('reviewLoopChurnReason ignores advisory-only rounds for moving-goalpost detection', () => {
  const reason = reviewLoopChurnReason([
    attempt(1, [{ file: 'src/alpha.ts', line: 1, severity: 'major', description: 'm1' }]),
    attempt(2, [{ file: 'src/beta.ts', line: 1, severity: 'minor', description: 'nit in beta' }]),
    attempt(3, [{ file: 'src/gamma.ts', line: 1, severity: 'major', description: 'm3' }]),
  ]);
  assert.equal(reason, undefined);
});

test('reviewLoopChurnReason detects stuck identical findings on consecutive rounds', () => {
  const reason = reviewLoopChurnReason([
    attempt(1, [{ file: 'src/a.ts', line: 1, severity: 'major', description: 'first issue' }]),
    attempt(2, [
      { file: 'src/a.ts', line: 5, severity: 'major', description: 'still   broken' },
      { file: 'src/b.ts', line: 9, severity: 'minor', description: 'second note' },
    ]),
    attempt(3, [
      { file: './src/b.ts', line: 9, severity: 'minor', description: 'second note' },
      { file: 'src/a.ts', line: 5, severity: 'major', description: 'still broken' },
    ]),
  ]);
  assert.ok(reason);
  assert.match(reason, /did not change/i);
  assert.match(reason, /2 reported finding/);
});
