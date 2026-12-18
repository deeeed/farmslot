import assert from 'node:assert/strict';
import test from 'node:test';

import {
  sourceSelectionLabel,
  stripSourcePatchContent,
  validateSourceSelection,
  validateSourceSelections,
} from '../src/sources/pins.js';
import { deriveSourceIntendedResolved } from '../src/sources/status-view.js';
import {
  SOURCE_PATCH_MAX_BYTES,
  sourcePatchSha256,
  validateSourcePatch,
  validateSourcePatchPayload,
} from '../src/sources/validation.js';

const declarations = [{ id: 'provider' }];
const base = 'a'.repeat(40);
const PATCH = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';

test('exact commits and local patches are run-only selections with exact identities', async () => {
  const sha = await sourcePatchSha256(PATCH);
  const patch = {
    sourceId: 'provider',
    selection: 'local-patch' as const,
    baseCommit: base,
    patchSha256: sha,
    patchContent: PATCH,
    label: 'fix 1',
  };
  assert.deepEqual(validateSourceSelection(patch, declarations), []);
  assert.deepEqual(
    validateSourceSelection({ sourceId: 'provider', selection: 'commit', ref: 'b'.repeat(64) }),
    [],
  );
  for (const scope of ['node', 'farm'] as const) {
    assert.match(validateSourceSelection(patch, declarations, scope).join(), /one run/);
    assert.match(
      validateSourceSelection(
        { sourceId: 'provider', selection: 'commit', ref: base },
        [],
        scope,
      ).join(),
      /one run/,
    );
  }
  for (const ref of ['abc1234', 'A'.repeat(40), 'main', `${base}0`])
    assert.match(
      validateSourceSelection({ sourceId: 'provider', selection: 'commit', ref }).join(),
      /full 40- or 64-character/,
    );
  assert.match(validateSourceSelection({ ...patch, baseCommit: 'abc' }).join(), /base commit/);
  assert.match(
    validateSourceSelection({ ...patch, patchSha256: 'F'.repeat(64) }).join(),
    /SHA-256/,
  );
  assert.match(validateSourceSelection({ ...patch, label: '../etc/passwd' }).join(), /not a path/);
  assert.match(validateSourceSelection({ ...patch, path: '/tmp/x.patch' }).join(), /unsupported/);
  assert.match(validateSourceSelection({ ...patch, env: { X: '1' } }).join(), /unsupported/);
  assert.match(validateSourceSelections([patch, patch]).join(), /once/);
  assert.equal(sourceSelectionLabel(patch), `local-patch:${sha.slice(0, 12)}@${base.slice(0, 8)}`);
  assert.equal(sourceSelectionLabel({ selection: 'commit', ref: base }), 'commit:aaaaaaaa');
  assert.equal('patchContent' in stripSourcePatchContent(patch), false);
});

test('patch payloads are bounded UTF-8 text diffs whose digest must match', async () => {
  const sha = await sourcePatchSha256(PATCH);
  assert.deepEqual(await validateSourcePatch(PATCH, sha), []);
  assert.match((await validateSourcePatch(PATCH, '0'.repeat(64))).join(), /does not match/);
  assert.match(validateSourcePatchPayload(`${PATCH}\0`).join(), /NUL/);
  assert.match(validateSourcePatchPayload(`${PATCH}\uFFFD`).join(), /UTF-8/);
  assert.match(validateSourcePatchPayload(`${PATCH}\uD800`).join(), /UTF-8/);
  assert.match(validateSourcePatchPayload(`${PATCH}GIT binary patch\n`).join(), /binary/);
  assert.match(validateSourcePatchPayload('just text').join(), /unified diff/);
  const oversized = PATCH + '+'.repeat(SOURCE_PATCH_MAX_BYTES);
  assert.match(validateSourcePatchPayload(oversized).join(), /512 KiB/);
  assert.equal(
    await sourcePatchSha256('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('intended versus resolved names every drift between selection, lock and receipts', () => {
  const sha = 'c'.repeat(64);
  const intent = { selection: 'local-patch' as const, baseCommit: base, patchSha256: sha };
  const resolved = {
    commit: base,
    baseCommit: base,
    patchSha256: sha,
    treeDigest: 'd'.repeat(64),
    lockDigest: 'e'.repeat(64),
  };
  const receipt = {
    nodeId: 'node-a',
    lockDigest: resolved.lockDigest,
    commit: base,
    treeDigest: resolved.treeDigest,
    patchSha256: sha,
    drift: [],
  };
  const clean = deriveSourceIntendedResolved(intent, resolved, [receipt]);
  assert.equal(clean.state, 'match');
  assert.equal(clean.containsLocalPatch, true);
  assert.equal(deriveSourceIntendedResolved(intent, undefined).state, 'pending');
  const drift = deriveSourceIntendedResolved(intent, { ...resolved, patchSha256: 'f'.repeat(64) }, [
    { ...receipt, treeDigest: '0'.repeat(64), drift: ['Source drift: provider'] },
  ]);
  assert.equal(drift.state, 'drift');
  assert.match(drift.drift.join('\n'), /Intended patch cccccccccccc resolved as ffffffffffff/);
  assert.match(drift.drift.join('\n'), /node-a tree 000000000000 differs/);
  assert.match(drift.drift.join('\n'), /node-a: Source drift: provider/);
  const stock = deriveSourceIntendedResolved({ selection: 'main' }, resolved);
  assert.match(stock.drift.join(), /unrequested local patch/);
  const commit = deriveSourceIntendedResolved(
    { selection: 'commit', ref: 'b'.repeat(40) },
    {
      commit: base,
    },
  );
  assert.match(commit.drift.join(), /Intended commit bbbbbbbbbbbb resolved as aaaaaaaaaaaa/);
});
