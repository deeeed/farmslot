import assert from 'node:assert/strict';
import test from 'node:test';

import { pickShellNode, shellFolders, shellKeyChoice } from './quick-shell-model.js';

test('`>` opens the first node, a named one, or says why it cannot tell', () => {
  const nodes = ['mini', 'macwork', 'macpro'];
  assert.equal(pickShellNode('', nodes).nodeId, 'mini');
  assert.equal(pickShellNode('MacPro', nodes).nodeId, 'macpro');
  assert.equal(pickShellNode('mi', nodes).nodeId, 'mini');
  assert.match(pickShellNode('mac', nodes).problem ?? '', /macwork and macpro/);
  assert.match(pickShellNode('gamma', nodes).problem ?? '', /No connected node/);
  assert.match(pickShellNode('', []).problem ?? '', /No node is connected/);
});

test('without a name, the last node launched on opens while it is connected', () => {
  const nodes = ['mini', 'macwork'];
  assert.equal(pickShellNode('', nodes, 'macwork').nodeId, 'macwork');
  assert.equal(pickShellNode('', nodes, 'gone').nodeId, 'mini');
  assert.equal(pickShellNode('mini', nodes, 'macwork').nodeId, 'mini');
});

test('a node offers its own last three folders, and home while there is room', () => {
  const folder = (nodeId: string, path: string) => ({ nodeId, path });
  const memory = {
    lastNodeId: 'mini',
    recentFolders: [
      ...['/a', '/b'].map((path) => folder('mini', path)),
      ...['/w', '~', '/x', '/y'].map((path) => folder('macwork', path)),
    ],
  };
  assert.deepEqual(shellFolders(memory, 'mini'), ['/a', '/b', '~']);
  assert.deepEqual(shellFolders(memory, 'macwork'), ['/w', '~', '/x']);
  assert.deepEqual(shellFolders(memory, 'macpro'), ['~']);
});

test('numbers and arrows pick folders and nodes, round the ends', () => {
  const nodes = { all: ['mini', 'macwork'], chosen: 'macwork' };
  const folders = { all: ['/a', '/b', '~'], chosen: '/a' };
  const pick = (key: string, chosen = folders.chosen) =>
    shellKeyChoice(key, nodes, { ...folders, chosen })?.value;
  assert.deepEqual(
    ['1', '2', '3', '4', 'x'].map((key) => pick(key)),
    [...folders.all, undefined, undefined],
  );
  assert.deepEqual([pick('ArrowRight'), pick('ArrowLeft')], ['mini', 'mini']);
  assert.deepEqual([pick('ArrowUp'), pick('ArrowDown')], ['~', '/b']);
  // A typed folder is on no button.
  assert.deepEqual([pick('ArrowUp', '/typed'), pick('ArrowDown', '/typed')], ['~', '/a']);
  assert.equal(shellKeyChoice('ArrowLeft', { all: [], chosen: '' }, folders), undefined);
});
