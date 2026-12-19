import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertLandedPrChange } from './source-resolution.js';

const fee = { path: 'src/fee.ts', additions: 4, deletions: 1 };
const feeTest = { path: 'src/fee.test.ts', additions: 9, deletions: 0 };

test('a merged PR anchors on its first parent only when the merge lands exactly the PR change', () => {
  // A squash merge lands the PR's files and line counts, in any order.
  assertLandedPrChange([fee, feeTest], [feeTest, fee]);
  for (const landed of [
    // A multi-commit rebase merge whose last commit touches only some PR files...
    [feeTest],
    // ...or touches every PR file but lands only its own lines.
    [{ ...fee, additions: 2 }, feeTest],
    [fee, feeTest, { path: 'src/other.ts', additions: 1, deletions: 0 }],
    [fee, fee],
    [],
  ])
    assert.throws(
      () => assertLandedPrChange(landed, [fee, feeTest]),
      /does not land exactly the PR change/,
    );
});
