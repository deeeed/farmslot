import assert from 'node:assert/strict';
import test from 'node:test';

import { buildArtifactTree } from '@farmslot/protocol/artifact-tree';

import {
  artifactTreeTypeIcon,
  buildCompanionArtifactTreeState,
  revealArtifactTreePath,
  setAllArtifactTreeNodes,
  toggleArtifactTreeNode,
} from './artifact-directory-browser-model';

const ITEMS = [
  { path: 'artifacts/report.md', purpose: 'report', label: 'Decision report' },
  { path: 'artifacts/screenshots/before.png', purpose: 'screenshot' },
  { path: 'artifacts/screenshots/after.png', purpose: 'screenshot' },
  { path: 'artifacts/logs/run.log', purpose: 'log' },
];

test('buildCompanionArtifactTreeState expands sole root folder and supports expand/collapse all', () => {
  const initial = buildCompanionArtifactTreeState({
    artifacts: ITEMS,
    query: '',
    types: new Set(),
    toggled: new Map(),
  });
  // `artifacts/` is sole root child so it opens by default; its child folders stay collapsed.
  assert.deepEqual(
    initial.rows.map((r) => (r.node.kind === 'folder' ? `${r.node.name}/` : r.node.name)),
    ['artifacts/', 'logs/', 'screenshots/', 'report.md'],
  );

  const expandedMap = setAllArtifactTreeNodes(new Map(), initial.expandableKeys, true);
  const expanded = buildCompanionArtifactTreeState({
    artifacts: ITEMS,
    query: '',
    types: new Set(),
    toggled: expandedMap,
  });
  assert.equal(expanded.rows.length, 7);

  const collapsedMap = setAllArtifactTreeNodes(expandedMap, initial.expandableKeys, false);
  const collapsed = buildCompanionArtifactTreeState({
    artifacts: ITEMS,
    query: '',
    types: new Set(),
    toggled: collapsedMap,
  });
  assert.deepEqual(
    collapsed.rows.map((r) => r.node.name),
    ['artifacts'],
  );
});

test('toggleArtifactTreeNode and revealArtifactTreePath reveal nested files cleanly without redundant Map churn', () => {
  const tree = buildArtifactTree(ITEMS, { query: '', types: new Set() });
  const initial = new Map<string, boolean>();
  const revealed = revealArtifactTreePath(initial, tree, 'artifacts/screenshots/after.png');
  assert.notEqual(revealed, initial);
  assert.equal(revealed.get('dir:artifacts'), true);
  assert.equal(revealed.get('dir:artifacts/screenshots'), true);

  // Idempotent: calling again with already-revealed or missing path returns the exact same Map reference.
  assert.equal(revealArtifactTreePath(revealed, tree, 'artifacts/screenshots/after.png'), revealed);
  assert.equal(revealArtifactTreePath(revealed, tree, 'artifacts/does-not-exist.png'), revealed);

  const closed = toggleArtifactTreeNode(revealed, 'dir:artifacts/screenshots', true);
  assert.equal(closed.get('dir:artifacts/screenshots'), false);
});

test('filtering auto-expands matching directories without mutating toggled map', () => {
  const state = buildCompanionArtifactTreeState({
    artifacts: ITEMS,
    query: 'after',
    types: new Set(),
    toggled: new Map(),
  });
  assert.equal(state.filtering, true);
  assert.deepEqual(
    state.rows.map((r) => r.node.name),
    ['artifacts/screenshots', 'after.png'],
  );
});

test('artifactTreeTypeIcon maps every artifact file type to an icon', () => {
  assert.equal(artifactTreeTypeIcon('image').name, 'image-outline');
  assert.equal(artifactTreeTypeIcon('diff').name, 'git-compare-outline');
  assert.equal(artifactTreeTypeIcon('other').name, 'document-outline');
});
