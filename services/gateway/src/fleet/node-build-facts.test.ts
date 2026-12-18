import assert from 'node:assert/strict';
import test from 'node:test';

import { nodeBuildFacts, nodeNativeHostFacts } from './node-build-facts.js';

const SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

test('a node build keeps only a full commit id, an ISO timestamp and a runtime digest', () => {
  assert.deepEqual(
    nodeBuildFacts({ buildSha: SHA, builtAt: '2026-12-18T22:19:48+08:00', runtimeBuild: DIGEST }),
    { buildSha: SHA, builtAt: '2026-12-18T22:19:48+08:00', runtimeBuild: DIGEST },
  );
  // A ref git would resolve to a moving commit, a non-date and free text are all dropped.
  for (const buildSha of ['main', 'HEAD~1', SHA.slice(0, 7), `${SHA}\n`])
    assert.deepEqual(nodeBuildFacts({ buildSha }), {}, buildSha);
  assert.deepEqual(nodeBuildFacts({ builtAt: 'yesterday' }), {});
  assert.deepEqual(nodeBuildFacts({ builtAt: '2026-13-45T99:99:99Z' }), {});
  assert.deepEqual(nodeBuildFacts({ runtimeBuild: 'dev build' }), {});
});

test('native host facts report skew with a release, or nothing', () => {
  assert.deepEqual(
    nodeNativeHostFacts({ nativeHostSkew: true, nativeHostRuntimeVersion: '0.54.0' }),
    {
      nativeHostSkew: true,
      nativeHostRuntimeVersion: '0.54.0',
    },
  );
  assert.deepEqual(
    nodeNativeHostFacts({ nativeHostSkew: true, nativeHostRuntimeVersion: '$(id)' }),
    {
      nativeHostSkew: true,
    },
  );
  for (const value of [undefined, null, 'skew', {}, { nativeHostSkew: 'true' }])
    assert.deepEqual(nodeNativeHostFacts(value), {});
});
