import assert from 'node:assert/strict';
import test from 'node:test';

import { pickShellNode } from './quick-shell-model.js';

test('`>` opens the first node, a named one, or says why it cannot tell', () => {
  const nodes = ['mini', 'macwork', 'macpro'];
  assert.equal(pickShellNode('', nodes).nodeId, 'mini');
  assert.equal(pickShellNode('MacPro', nodes).nodeId, 'macpro');
  assert.equal(pickShellNode('mi', nodes).nodeId, 'mini');
  assert.match(pickShellNode('mac', nodes).problem ?? '', /macwork and macpro/);
  assert.match(pickShellNode('gamma', nodes).problem ?? '', /No connected node/);
  assert.match(pickShellNode('', []).problem ?? '', /No node is connected/);
});
