import assert from 'node:assert/strict';
import test from 'node:test';

import type { AcceptanceCriterionStatus } from '@farmslot/protocol';

import {
  classifyAcceptanceClaimState,
  classifyAcceptanceClaimTone,
} from '../src/acceptance-claim-state.js';

test('a proven criterion reads "Proven in app" only when its proof observed the UI', () => {
  const label = (extra: Partial<AcceptanceCriterionStatus>) => {
    const status: AcceptanceCriterionStatus = {
      id: 'AC-1',
      text: 'The payment is confirmed.',
      verdict: 'proven',
      proofMode: 'state',
      evidence: [],
      recipeNodes: [],
      ...extra,
    };
    const state = classifyAcceptanceClaimState({ id: 'AC-1', status }, new Set(), false);
    return [state, classifyAcceptanceClaimTone(state)];
  };
  assert.deepEqual(label({ evidenceClass: 'observed_behavior' }), ['Proven in app', 'proven']);
  assert.deepEqual(label({ evidenceClass: 'controlled_probe' }), ['Proven by probe', 'proven']);
  assert.deepEqual(label({ evidenceClass: 'tests_only' }), ['Proven by tests only', 'proven']);
  assert.deepEqual(label({ evidenceClass: 'unverified' }), ['Unverified', 'issue']);
  assert.deepEqual(label({ proofMode: 'review' }), ['Verified in code', 'proven']);
  // Older ledgers state no class, so nothing says the app was observed.
  assert.deepEqual(label({}), ['Proven', 'proven']);
});
