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
  landedFiles: [
    { path: 'src/fee.ts', additions: 4, deletions: 1 },
    { path: 'src/fee.test.ts', additions: 9, deletions: 0 },
  ],
  prFiles: [
    { path: 'src/fee.test.ts', additions: 9, deletions: 0 },
    { path: 'src/fee.ts', additions: 4, deletions: 1 },
  ],
};

test('a merged PR is anchored on its merge commit first parent, PR shas kept as provenance', () => {
  assert.deepEqual(pinMergedPrAnchors(squash), {
    baseSha: sha('b'),
    headSha: sha('c'),
    prBaseSha: sha('a'),
    prHeadSha: sha('d'),
  });
});

test('a landed range that does not carry exactly the PR change is refused', () => {
  const [fee, feeTest] = squash.landedFiles;
  for (const landedFiles of [
    // A multi-commit rebase merge whose last commit touches only some PR files.
    [feeTest],
    // ...or touches every PR file, but lands only its own lines.
    [{ ...fee, additions: 2 }, feeTest],
    [...squash.landedFiles, { path: 'src/other.ts', additions: 1, deletions: 0 }],
    [fee, fee],
    [],
  ])
    assert.throws(
      () => pinMergedPrAnchors({ ...squash, landedFiles }),
      /does not land exactly the PR change/,
    );
  assert.throws(
    () => pinMergedPrAnchors({ ...squash, landedFiles: [], prFiles: [] }),
    /does not land exactly the PR change/,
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
