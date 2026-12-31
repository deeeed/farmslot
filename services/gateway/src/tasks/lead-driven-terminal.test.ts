import assert from 'node:assert/strict';
import { test } from 'node:test';

import { creationRequestForFreeze } from '../runs/store/build-validation.js';

import { assertLeadSettledContract } from './lead-driven-terminal.js';

test('a task file cannot grant a run the lead-settled contract', () => {
  const forged = { leadSettles: true };
  assert.throws(() => assertLeadSettledContract({}, forged), /Only a lead-driven run/);
  assertLeadSettledContract({}, {});
  assertLeadSettledContract({}, undefined);
  assertLeadSettledContract({ engineState: { interactiveDev: { leadDriven: true } } }, forged);
});

test('the frozen request keeps a run lead-driven when its pack default chose that', () => {
  const asked = { project: 'proof', ticketOrPr: 'Greet', flowType: 'dev' as const };
  const parentSession = { sessionId: 'lead', executionNodeId: 'local' };
  const planned = { ...asked, interactive: true, parentSession };
  assert.deepEqual(creationRequestForFreeze(planned, asked), planned);
  assert.deepEqual(creationRequestForFreeze(asked, asked), asked);
});
