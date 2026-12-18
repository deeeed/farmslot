import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunSourceProvenance, SourceLock } from '@farmslot/protocol';

import { sourceTestLock, sourceTestPlan } from '../../sources/source.test-support.js';

import { assertPublicBenchSourcesPublishable } from './public-bench-guard.js';

function provenance(lock: SourceLock, containsLocalPatch?: true): RunSourceProvenance {
  return {
    state: 'locked',
    attemptId: 'run-1:1',
    lock,
    workerLock: lock,
    receiptIds: [],
    bindings: [],
    attempts: [],
    ...(containsLocalPatch ? { containsLocalPatch } : {}),
  };
}

test('public bench export refuses runs that executed a local source patch', () => {
  const stock = sourceTestLock();
  const patched: SourceLock = { ...stock, containsLocalPatch: true };
  for (const run of [
    { id: 'run-1', sourceProvenance: provenance(stock, true) },
    { id: 'run-1', sourceProvenance: provenance(patched) },
    { id: 'run-1', sourcePlan: sourceTestPlan(patched) },
  ])
    assert.throws(
      () => assertPublicBenchSourcesPublishable(run),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        error.code === 'SOURCE_LOCAL_PATCH_UNPUBLISHABLE' &&
        /local source patch/.test(error.message),
    );
});

test('public bench export allows stock and legacy runs', () => {
  assert.doesNotThrow(() =>
    assertPublicBenchSourcesPublishable({
      id: 'run-1',
      sourceProvenance: provenance(sourceTestLock()),
      sourcePlan: sourceTestPlan(),
    }),
  );
  assert.doesNotThrow(() => assertPublicBenchSourcesPublishable({ id: 'legacy' }));
});
