import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReviewInterdiffReceipt } from '@farmslot/protocol';

import {
  coldReviewScope,
  continuationReviewScope,
  deltaFallbackReviewScope,
  reviewConvergenceGuidance,
} from './convergence-guidance.js';
import { interdiffReviewScope } from './interdiff.js';
import { reviewConvergenceGuidance as reExportedGuidance } from './review-round-budget.js';

const RECEIPT: ReviewInterdiffReceipt = {
  version: 1,
  oldBaseSha: '1'.repeat(40),
  oldHeadSha: '2'.repeat(40),
  newBaseSha: '3'.repeat(40),
  newHeadSha: '4'.repeat(40),
  rangeDiffHash: '5'.repeat(64),
  qualification: 'reliable',
  priorCommitCount: 2,
  unmatchedOverlappingPairs: 0,
  upstreamOverlapFiles: [],
  deltaPaths: ['src/a.ts'],
};

test('reviewConvergenceGuidance is re-exported from review-round-budget', () => {
  assert.equal(reExportedGuidance, reviewConvergenceGuidance);
});

test('reviewConvergenceGuidance round 1 includes concrete trigger bar only', () => {
  const r1 = reviewConvergenceGuidance(1);
  assert.match(r1, /Concrete trigger bar/);
  assert.match(r1, /blocker.*major/);
  assert.match(r1, /minor.*nit/);
  assert.doesNotMatch(r1, /Round 2 scope lock/);
  assert.doesNotMatch(r1, /convergence policy/);
  assert.doesNotMatch(r1, /review-result\.json|coverage|warm-delta|approval/i);
  // Non-positive or non-integer rounds normalize safely to round 1.
  assert.equal(reviewConvergenceGuidance(0), r1);
  assert.equal(reviewConvergenceGuidance(-2), r1);
  assert.equal(reviewConvergenceGuidance(1.5), r1);
});

test('reviewConvergenceGuidance round 2 adds scope lock', () => {
  const r2 = reviewConvergenceGuidance(2);
  assert.match(r2, /Concrete trigger bar/);
  assert.match(r2, /Round 2 scope lock/);
  assert.match(r2, /unchanged code already reviewed in round 1/);
  assert.doesNotMatch(r2, /convergence policy/);
  assert.doesNotMatch(r2, /review-result\.json|coverage|warm-delta|approval/i);
});

test('reviewConvergenceGuidance round 3+ renders convergence policy with optional limit', () => {
  const r3NoLimit = reviewConvergenceGuidance(3);
  assert.match(r3NoLimit, /Concrete trigger bar/);
  assert.match(r3NoLimit, /Round 3 convergence policy:/);
  assert.match(r3NoLimit, /advisory-only and non-blocking/);
  assert.doesNotMatch(r3NoLimit, /Round 2 scope lock/);
  assert.doesNotMatch(r3NoLimit, /Round 3 of/);
  assert.doesNotMatch(r3NoLimit, /review-result\.json|coverage|warm-delta|approval/i);

  const r3WithLimit = reviewConvergenceGuidance(3, 5);
  assert.match(r3WithLimit, /Round 3 of 5 convergence policy:/);

  const r4WithLimit = reviewConvergenceGuidance(4, 5);
  assert.match(r4WithLimit, /Round 4 of 5 convergence policy:/);
});

test('review scopes embed round-appropriate convergence guidance', () => {
  const contDefault = continuationReviewScope({
    priorHeadSha: 'aaa',
    currentHeadSha: 'bbb',
    priorArtifactDir: 'artifacts/loop-1',
  });
  assert.match(contDefault, /Concrete trigger bar/);
  assert.match(contDefault, /Round 2 scope lock/);

  const contR3 = continuationReviewScope({
    priorHeadSha: 'aaa',
    currentHeadSha: 'bbb',
    priorArtifactDir: 'artifacts/loop-2',
    round: 3,
    limit: 5,
  });
  assert.match(contR3, /Round 3 of 5 convergence policy/);

  const fallbackDefault = deltaFallbackReviewScope({
    reason: 'session unavailable',
    comparedRanges: ['aaa..bbb'],
    priorIssues: [],
  });
  assert.match(fallbackDefault, /Concrete trigger bar/);
  assert.match(fallbackDefault, /Round 2 scope lock/);

  const fallbackR3 = deltaFallbackReviewScope({
    reason: 'session unavailable',
    comparedRanges: ['aaa..bbb'],
    priorIssues: [],
    round: 3,
  });
  assert.match(fallbackR3, /Round 3 convergence policy/);

  const interdiffDefault = interdiffReviewScope(RECEIPT, 'inputs/interdiff.json', [], 'warm');
  assert.match(interdiffDefault, /Round 2 scope lock/);

  const interdiffR3 = interdiffReviewScope(RECEIPT, 'inputs/interdiff.json', [], 'warm', 3, 5);
  assert.match(interdiffR3, /Round 3 of 5 convergence policy/);

  const coldR1 = coldReviewScope({
    baseSha: '1'.repeat(40),
    headSha: '2'.repeat(40),
    diffPath: 'artifacts/diff.patch',
  });
  assert.match(coldR1, /Concrete trigger bar/);
  assert.doesNotMatch(coldR1, /Round 2 scope lock/);
});
