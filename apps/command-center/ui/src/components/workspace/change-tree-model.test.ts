import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildChangeTree, collectTreeDirPaths } from './change-tree-model.js';

test('buildChangeTree sorts directories before files, rolls up stats/counts/comments, and preserves uncompacted hierarchy by default', () => {
  const tree = buildChangeTree([
    { path: 'README.md', additions: 1, deletions: 0, commentCount: 1 },
    { path: 'a/b/c/file2.ts', additions: 5, deletions: 2, commentCount: 2 },
    { path: 'a/b/c/file1.ts', additions: 3, deletions: 1, commentCount: 0 },
  ]);

  assert.equal(tree.length, 2);
  assert.equal(tree[0].type, 'dir');
  assert.equal(tree[0].name, 'a');
  assert.equal(tree[0].path, 'a');
  assert.equal(tree[0].count, 2);
  assert.equal(tree[0].directFileCount, 0);
  assert.equal(tree[0].additions, 8);
  assert.equal(tree[0].deletions, 3);
  assert.equal(tree[0].commentCount, 2);
  assert.equal(tree[1].type, 'file');
  assert.equal(tree[1].name, 'README.md');
  assert.deepEqual(collectTreeDirPaths(tree), ['a', 'a/b', 'a/b/c']);
});

test('buildChangeTree compacts single-child chains when compact=true and rolls up stats accurately', () => {
  const tree = buildChangeTree(
    [
      {
        path: '02-org-adoption/evidence/generated/pr-stats-daily.csv',
        additions: 109,
        deletions: 109,
      },
      { path: '02-org-adoption/evidence/generated/untracked.tsv', additions: 4, deletions: 0 },
      { path: 'src/app.ts', additions: 10, deletions: 2 },
      { path: 'src/nested/util.ts', additions: 5, deletions: 1 },
    ],
    { compact: true },
  );

  assert.equal(tree.length, 2);
  assert.equal(tree[0].type, 'dir');
  assert.equal(tree[0].name, '02-org-adoption/evidence/generated');
  assert.equal(tree[0].path, '02-org-adoption/evidence/generated');
  assert.equal(tree[0].count, 2);
  assert.equal(tree[0].directFileCount, 2);
  assert.equal(tree[0].additions, 113);
  assert.equal(tree[0].deletions, 109);

  assert.equal(tree[1].type, 'dir');
  assert.equal(tree[1].name, 'src');
  assert.equal(tree[1].count, 2);
  assert.equal(tree[1].directFileCount, 1);
  assert.equal(tree[1].additions, 15);
  assert.equal(tree[1].deletions, 3);

  assert.deepEqual(collectTreeDirPaths(tree), [
    '02-org-adoption/evidence/generated',
    'src',
    'src/nested',
  ]);
});
