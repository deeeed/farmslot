import assert from 'node:assert/strict';
import test from 'node:test';

import { nodeBuildFacts, nodeMetadataHostFacts, nodeNativeHostFacts } from './node-build-facts.js';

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
  // Date.parse rolls these over to another day instead of refusing them.
  for (const builtAt of ['2026-02-30T00:00:00Z', '2026-04-31T12:00:00Z', '2026-02-28T24:00:00Z'])
    assert.deepEqual(nodeBuildFacts({ builtAt }), {}, builtAt);
  assert.deepEqual(nodeBuildFacts({ builtAt: '2028-02-29T00:00:00Z' }), {
    builtAt: '2028-02-29T00:00:00Z',
  });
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
  for (const version of ['1.2.3-rc.1', '1.2.3+abc', '1.2.3-rc.1+abc'])
    assert.deepEqual(
      nodeNativeHostFacts({ nativeHostSkew: true, nativeHostRuntimeVersion: version }),
      { nativeHostSkew: true, nativeHostRuntimeVersion: version },
    );
  assert.deepEqual(
    nodeNativeHostFacts({ nativeHostSkew: true, nativeHostRuntimeVersion: '$(id)' }),
    {
      nativeHostSkew: true,
    },
  );
  const host = {
    nativeHostSkew: true,
    nativeHostRuntimeBuild: DIGEST,
    nativeHostEvalCapsuleVersion: 1,
    nativeHostEvalCapsuleIncompatible: false,
  };
  assert.deepEqual(nodeNativeHostFacts(host), host);
  // Malformed facts are dropped, so the eval guard treats the host as incompatible.
  assert.deepEqual(
    nodeNativeHostFacts({
      nativeHostSkew: true,
      nativeHostRuntimeBuild: 'dev build',
      nativeHostEvalCapsuleVersion: '1',
      nativeHostEvalCapsuleIncompatible: 'false',
    }),
    { nativeHostSkew: true },
  );
  assert.deepEqual(
    nodeMetadataHostFacts({
      hostUpdatePending: true,
      hostRuntimeBuild: DIGEST,
      hostEvalCapsuleVersion: 1,
      hostEvalCapsuleIncompatible: false,
    }),
    host,
  );
  assert.deepEqual(nodeMetadataHostFacts({ hostRuntimeBuild: DIGEST }), {});
  // The gateway compares the version even when the node's own runtime matches its host.
  assert.deepEqual(nodeNativeHostFacts({ ...host, nativeHostSkew: undefined }), {
    nativeHostEvalCapsuleVersion: 1,
  });
  for (const value of [undefined, null, 'skew', {}, { nativeHostSkew: 'true' }])
    assert.deepEqual(nodeNativeHostFacts(value), {});
});
