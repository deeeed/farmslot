import assert from 'node:assert/strict';
import test from 'node:test';

import {
  sourceSelectionLabel,
  stripSourcePatchContent,
  validateSourceSelection,
  validateSourceSelections,
} from '../src/sources/pins.js';
import {
  deriveSourceIntendedResolved,
  deriveSourceStatusView,
} from '../src/sources/status-view.js';
import {
  SOURCE_PATCH_AGGREGATE_MAX_BYTES,
  SOURCE_PATCH_MAX_BYTES,
  sourcePatchEncodedBytes,
  sourcePatchSha256,
  validateSourcePatch,
  validateSourcePatchAggregate,
  validateSourcePatchPayload,
} from '../src/sources/validation.js';

import { sourceStatusFixture } from './fixtures/source-status.js';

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
  const ingress = { allowLocalPatch: true };
  assert.deepEqual(validateSourceSelection(patch, declarations, ingress), []);
  // Queued and other persisted requests refuse patches (and their bytes) by default.
  assert.match(validateSourceSelection(patch, declarations).join(), /only by direct run creation/);
  assert.match(validateSourceSelections([patch]).join(), /only by direct run creation/);
  assert.deepEqual(
    validateSourceSelection({ sourceId: 'provider', selection: 'commit', ref: 'b'.repeat(64) }),
    [],
  );
  for (const scope of ['node', 'farm'] as const) {
    assert.match(
      validateSourceSelection(patch, declarations, { ...ingress, scope }).join(),
      /one run/,
    );
    assert.match(
      validateSourceSelection({ sourceId: 'provider', selection: 'commit', ref: base }, [], {
        scope,
      }).join(),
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
  assert.match(validateSourceSelections([patch, patch], undefined, ingress).join(), /once/);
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
  // Two patches at the per-patch bound cannot share one 1 MiB node-link request.
  const half = PATCH + `+${'x'.repeat(SOURCE_PATCH_MAX_BYTES - PATCH.length - 2)}\n`;
  assert.deepEqual(validateSourcePatchPayload(half), []);
  const pair = ['one', 'two'].map((sourceId) => ({
    sourceId,
    selection: 'local-patch' as const,
    baseCommit: base,
    patchSha256: sha,
    patchContent: half,
  }));
  assert.ok(sourcePatchEncodedBytes([half, half]) > SOURCE_PATCH_AGGREGATE_MAX_BYTES);
  assert.match(
    validateSourceSelections(pair, undefined, { allowLocalPatch: true }).join(),
    /must total at most 768 KiB/,
  );
  assert.deepEqual(validateSourcePatchAggregate([pair[0]]), []);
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

test('a planned local patch compares against its reported lock; execution waits for a receipt', () => {
  const original = sourceStatusFixture();
  const patchSha256 = 'e'.repeat(64);
  const pin = {
    sourceId: 'pack',
    selection: 'local-patch' as const,
    ref: base,
    baseCommit: base,
    patchSha256,
    patchTreeDigest: 'f'.repeat(64),
    scope: 'run' as const,
    targetId: 'planned',
    actor: 'operator',
    declarationRevision: 1,
    revision: 3,
    baseMainCommit: base,
    createdAt: '2026-12-18T00:00:00Z',
  };
  const lock = original.locks[0];
  lock.context = { project: 'demo', runId: 'planned' };
  lock.digest = '9'.repeat(64);
  lock.containsLocalPatch = true;
  lock.entries[0] = {
    ...lock.entries[0],
    effectiveRef: base,
    scope: 'run',
    treeDigest: pin.patchTreeDigest,
    baseCommit: base,
    patchSha256,
    pin,
  };
  original.effectiveSelections![0] = {
    ...original.effectiveSelections![0],
    effectiveRef: base,
    scope: 'run',
    pin,
  };
  original.resolutions[0] = { ...original.resolutions[0], ref: base, commit: base };
  original.runSource = { runId: 'planned', state: 'planned', lockDigest: lock.digest };
  const receipt = {
    lockDigest: lock.digest,
    sources: [
      {
        sourceId: 'pack',
        commit: base,
        treeDigest: pin.patchTreeDigest,
        protection: 'read-only-volume' as const,
        patchSha256,
      },
    ],
    verifiedAt: '2026-12-18T00:01:00Z',
    drift: [],
  };
  // Planning materializes the lock on the gateway first; that receipt proves nothing about
  // the execution node, so execution stays pending.
  original.nodes = [{ nodeId: 'gateway', materializations: [structuredClone(receipt)] }];
  const view = deriveSourceStatusView(original, { params: { runId: 'planned' }, actions: [] });
  const planned = view.rows[0].comparison;
  assert.equal(planned.state, 'match', planned.drift.join('; '));
  assert.equal(planned.resolved?.lockDigest, lock.digest);
  assert.equal(planned.resolved?.patchSha256, patchSha256);
  assert.equal(planned.execution, 'pending');

  // A clean receipt from the execution node verifies; one with another patch is drift.
  original.runSource = { ...original.runSource, state: 'locked' };
  original.nodes.push({ nodeId: 'node-1', materializations: [receipt] });
  const verified = deriveSourceStatusView(original, { params: { runId: 'planned' }, actions: [] });
  assert.equal(verified.rows[0].comparison.execution, 'verified');
  receipt.sources[0].patchSha256 = '0'.repeat(64);
  const drifted = deriveSourceStatusView(original, { params: { runId: 'planned' }, actions: [] });
  assert.equal(drifted.rows[0].comparison.state, 'drift');
  assert.equal(drifted.rows[0].comparison.execution, 'pending');
  // A lock bound to another execution node is not verified by node-1's receipt.
  const elsewhere = deriveSourceIntendedResolved(
    { selection: 'main' },
    { commit: base, treeDigest: pin.patchTreeDigest, lockDigest: lock.digest },
    [{ nodeId: 'node-1', lockDigest: lock.digest, commit: base, drift: [] }],
    'node-2',
  );
  assert.equal(elsewhere.execution, 'pending');
});
