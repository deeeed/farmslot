import assert from 'node:assert/strict';
import test from 'node:test';

import { skillSessionDelivery } from './use-native-skill-actions';

const ready = { writable: true, connected: true, pending: undefined, session: { id: 's1' } };

test('skills for the session go as a separate message when the session can take one', () => {
  assert.equal(skillSessionDelivery(ready), 'message');
});

test('otherwise skills become draft tokens instead of replacing the draft', () => {
  assert.equal(skillSessionDelivery({ ...ready, pending: { commandId: 'c1' } }), 'draft-tokens');
  assert.equal(skillSessionDelivery({ ...ready, writable: false }), 'draft-tokens');
  assert.equal(skillSessionDelivery({ ...ready, connected: false }), 'draft-tokens');
  assert.equal(skillSessionDelivery({ ...ready, session: undefined }), 'draft-tokens');
});
