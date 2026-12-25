import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Events,
  isRuntimeCapabilityProofMode,
  Methods,
  RUNTIME_CAPABILITY_PROOF_MODES,
  RuntimeCapabilityMethods,
} from '../src/index.js';

test('runtime capability methods and lifecycle event use the shared protocol registry', () => {
  assert.deepEqual(RuntimeCapabilityMethods, {
    list: 'runtime.capability.list',
    acquire: 'runtime.capability.acquire',
    release: 'runtime.capability.release',
    status: 'runtime.capability.status',
    claims: 'runtime.capability.claims',
    stopWarm: 'runtime.capability.stopWarm',
  });
  assert.equal(Methods.RUNTIME_CAPABILITY_ACQUIRE, RuntimeCapabilityMethods.acquire);
  assert.equal(Events.RUNTIME_CAPABILITY_LIFECYCLE, 'runtime.capability.lifecycle');
});

test('proof modes are exported as a value so clients build option lists from the protocol', () => {
  // The CLI's `--mode` choices and the Gateway's validator both read this, so a
  // new mode cannot be accepted by one and rejected by the other.
  assert.deepEqual([...RUNTIME_CAPABILITY_PROOF_MODES], ['state', 'visual', 'mixed']);
  for (const mode of RUNTIME_CAPABILITY_PROOF_MODES) {
    assert.equal(isRuntimeCapabilityProofMode(mode), true);
  }
  assert.equal(isRuntimeCapabilityProofMode('screenshot'), false);
  assert.equal(isRuntimeCapabilityProofMode(undefined), false);
});
