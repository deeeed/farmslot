import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deriveSourceIntendedResolved } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderSourceComparison, sourceResolvedLabel } from './source-comparison.js';

const base = 'a'.repeat(40);
const patched = 'b'.repeat(40);
const patch = 'c'.repeat(64);
const tree = 'd'.repeat(64);
const lock = 'e'.repeat(64);

const text = (value: unknown) =>
  litText(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

test('pending comparison shows the intended ref as unresolved without a patch marker', () => {
  const comparison = deriveSourceIntendedResolved({ selection: 'main', ref: 'main' }, undefined);
  assert.equal(sourceResolvedLabel(comparison), 'unresolved');
  assert.equal(text(renderSourceComparison('app', comparison)), 'pending main -> unresolved');
});

test('matching commit shows short commit, tree and lock digests', () => {
  const comparison = deriveSourceIntendedResolved(
    { selection: 'commit', ref: base },
    { commit: base, treeDigest: tree, lockDigest: lock },
  );
  assert.equal(
    text(renderSourceComparison('app', comparison)),
    `match commit:${base.slice(0, 8)} -> commit aaaaaaaa, tree dddddddddddd, lock eeeeeeeeeeee receipt pending`,
  );
});

test('local patch shows the patch over its base and the local patch marker', () => {
  const comparison = deriveSourceIntendedResolved(
    { selection: 'local-patch', ref: base, baseCommit: base, patchSha256: patch },
    { commit: patched, baseCommit: base, patchSha256: patch, treeDigest: tree, lockDigest: lock },
  );
  assert.equal(
    sourceResolvedLabel(comparison),
    'commit bbbbbbbb, local-patch:cccccccccccc over aaaaaaaa, tree dddddddddddd, lock eeeeeeeeeeee',
  );
  assert.match(
    text(renderSourceComparison('app', comparison)),
    /^match .* local patch receipt pending$/,
  );
});

test('drift renders the state and every reason', () => {
  const comparison = deriveSourceIntendedResolved(
    { selection: 'commit', ref: base },
    { commit: patched, treeDigest: tree, lockDigest: lock },
    [{ nodeId: 'mini', lockDigest: lock, commit: base, treeDigest: tree, drift: [] }],
  );
  assert.equal(comparison.state, 'drift');
  const rendered = text(renderSourceComparison('app', comparison));
  assert.match(rendered, /^drift commit:aaaaaaaa -> commit bbbbbbbb/);
  for (const reason of comparison.drift) assert.ok(rendered.includes(reason), reason);
});

test('a clean receipt for the resolved lock shows node verification', () => {
  const comparison = deriveSourceIntendedResolved(
    { selection: 'commit', ref: base },
    { commit: base, treeDigest: tree, lockDigest: lock },
    [{ nodeId: 'mini', lockDigest: lock, commit: base, treeDigest: tree, drift: [] }],
  );
  assert.equal(comparison.execution, 'verified');
  assert.match(text(renderSourceComparison('app', comparison)), /node verified$/);
});
