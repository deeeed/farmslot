import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pinMergedPrAnchors, resolveLandedPrRange } from './merged-pr-anchors.js';

const sha = (digit: string) => digit.repeat(40);
const squash = {
  mergeCommitSha: sha('c'),
  firstParentSha: sha('b'),
  // GitHub's recorded base lags far behind where the squash landed.
  prBaseSha: sha('a'),
  prHeadSha: sha('d'),
  landedFiles: ['src/fee.ts', 'src/fee.test.ts'],
  prFiles: ['src/fee.test.ts', 'src/fee.ts'],
};

test('a merged PR is anchored on its merge commit first parent, PR shas kept as provenance', () => {
  assert.deepEqual(pinMergedPrAnchors(squash), {
    baseSha: sha('b'),
    headSha: sha('c'),
    prBaseSha: sha('a'),
    prHeadSha: sha('d'),
  });
});

test('a landed range that does not carry exactly the PR files is refused', () => {
  // A multi-commit rebase merge: the first parent already holds the earlier commits.
  assert.throws(
    () => pinMergedPrAnchors({ ...squash, landedFiles: ['src/fee.test.ts'] }),
    /does not land exactly the PR files/,
  );
  assert.throws(
    () => pinMergedPrAnchors({ ...squash, landedFiles: [...squash.landedFiles, 'src/other.ts'] }),
    /does not land exactly the PR files/,
  );
  assert.throws(
    () => pinMergedPrAnchors({ ...squash, landedFiles: [], prFiles: [] }),
    /does not land exactly the PR files/,
  );
});

test('a merged PR without a distinct full first parent or merge commit is refused', async () => {
  assert.throws(
    () => pinMergedPrAnchors({ ...squash, firstParentSha: sha('c') }),
    /distinct first-parent/,
  );
  assert.throws(() => pinMergedPrAnchors({ ...squash, firstParentSha: 'abc1234' }), /first-parent/);
  for (const mergeCommitSha of [null, undefined, 'abc1234'])
    await assert.rejects(
      resolveLandedPrRange('example/repo', {
        number: 1,
        mergeCommitSha,
        baseSha: sha('a'),
        headSha: sha('d'),
      }),
      /full merge commit SHA/,
    );
});
