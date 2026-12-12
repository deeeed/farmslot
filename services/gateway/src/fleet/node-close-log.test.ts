import assert from 'node:assert/strict';
import test from 'node:test';

import { nodeClosedLine } from './node-close-log.js';

test('a lost node connection is logged with its close code and reason', () => {
  assert.equal(
    nodeClosedLine('node-a', 1013, Buffer.from('Conversation resync required')),
    'Node disconnected: node-a (code 1013: Conversation resync required)',
  );
  assert.equal(
    nodeClosedLine('node-a', 1006, Buffer.alloc(0)),
    'Node disconnected: node-a (code 1006)',
  );
});
