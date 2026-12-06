import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ancestorArtifactTreeKeysForPath,
  type ArtifactTreeFilter,
  type ArtifactTreeItem,
  artifactTreeKeyAction,
  buildArtifactTree,
  classifyArtifactTreeFileType,
  collectExpandableArtifactTreeKeys,
  countArtifactTreeFileTypes,
  countArtifactTreeFolders,
  flattenArtifactTreeRows,
  highlightArtifactMatchSegments,
  selectArtifactTreeKeyFiles,
} from '../src/artifact-tree.js';

const NO_FILTER: ArtifactTreeFilter = { query: '', types: new Set() };

const SAMPLE: ArtifactTreeItem[] = [
  { path: 'artifacts/report.md', purpose: 'report', label: 'Final Report' },
  {
    path: 'artifacts/checks/CHECKLIST.md/18-18c36200-2bbc-4935-b8f1-7df6c505daf9.log',
    purpose: 'other',
  },
  {
    path: 'artifacts/checks/CHECKLIST.md/18-23199ca3-1a44-4006-99e1-9993853b1569.log',
    purpose: 'other',
  },
  { path: 'artifacts/checks/CHECKLIST.md/18.json', purpose: 'other' },
  { path: 'artifacts/videos/run.mp4', purpose: 'video' },
  { path: 'artifacts/screenshots/after.png', purpose: 'screenshot', label: 'After confirmation' },
  { path: 'artifacts/diff.txt', purpose: 'diff' },
];

test('buildArtifactTree nests folders first, merges single-folder chains, and groups attempts', () => {
  const tree = buildArtifactTree(SAMPLE, NO_FILTER);
  const lines = flattenArtifactTreeRows(tree, () => true).map(({ node, depth }) => {
    const pad = '  '.repeat(depth);
    if (node.kind === 'folder') return `${pad}${node.name}/ (${node.fileCount})`;
    if (node.kind === 'attempts') return `${pad}${node.name} x${node.files.length}`;
    return `${pad}${node.name}`;
  });
  assert.deepEqual(lines, [
    'artifacts/ (7)',
    '  checks/CHECKLIST.md/ (3)',
    '    18-*.log x2',
    '      18-18c36200-2bbc-4935-b8f1-7df6c505daf9.log',
    '      18-23199ca3-1a44-4006-99e1-9993853b1569.log',
    '    18.json',
    '  screenshots/ (1)',
    '    after.png',
    '  videos/ (1)',
    '    run.mp4',
    '  diff.txt',
    '  report.md',
  ]);
  assert.equal(countArtifactTreeFolders(tree), 4);
});

test('buildArtifactTree filters across path, label, purpose, and file types', () => {
  const byLabel = buildArtifactTree(SAMPLE, { query: 'confirmation', types: new Set() });
  assert.equal(byLabel.fileCount, 1);
  const byMultiTerm = buildArtifactTree(SAMPLE, { query: 'CHECKLIST json', types: new Set() });
  assert.equal(byMultiTerm.fileCount, 1);
  const byType = buildArtifactTree(SAMPLE, { query: '', types: new Set(['image', 'video']) });
  assert.equal(byType.fileCount, 2);
});

test('collectExpandableArtifactTreeKeys and ancestorArtifactTreeKeysForPath support expand/collapse and reveal', () => {
  const tree = buildArtifactTree(SAMPLE, NO_FILTER);
  const expandable = collectExpandableArtifactTreeKeys(tree);
  assert.deepEqual(expandable, [
    'dir:artifacts',
    'dir:artifacts/checks/CHECKLIST.md',
    'attempts:artifacts/checks/CHECKLIST.md/18-*.log',
    'dir:artifacts/screenshots',
    'dir:artifacts/videos',
  ]);
  assert.deepEqual(
    ancestorArtifactTreeKeysForPath(
      tree,
      'artifacts/checks/CHECKLIST.md/18-23199ca3-1a44-4006-99e1-9993853b1569.log',
    ),
    [
      'dir:artifacts',
      'dir:artifacts/checks/CHECKLIST.md',
      'attempts:artifacts/checks/CHECKLIST.md/18-*.log',
    ],
  );
  assert.deepEqual(ancestorArtifactTreeKeysForPath(tree, 'artifacts/missing.txt'), []);
});

test('classifyArtifactTreeFileType and countArtifactTreeFileTypes classify all artifact categories', () => {
  assert.equal(classifyArtifactTreeFileType({ path: 'a/b.png' }), 'image');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/b.webm' }), 'video');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/report.md' }), 'markdown');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/meta.json' }), 'json');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/changes.patch' }), 'diff');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/run.log' }), 'log');
  assert.equal(classifyArtifactTreeFileType({ path: 'a/archive.bin' }), 'other');
  const counts = countArtifactTreeFileTypes(SAMPLE);
  assert.equal(counts.all, 7);
  assert.equal(counts.image, 1);
  assert.equal(counts.video, 1);
  assert.equal(counts.markdown, 1);
  assert.equal(counts.json, 1);
  assert.equal(counts.diff, 1);
  assert.equal(counts.log, 2);
});

test('highlightArtifactMatchSegments highlights matched query text cleanly', () => {
  assert.deepEqual(highlightArtifactMatchSegments('after-confirmation.png', 'confirm'), [
    { text: 'after-', match: false },
    { text: 'confirm', match: true },
    { text: 'ation.png', match: false },
  ]);
  assert.deepEqual(highlightArtifactMatchSegments('report.md', ''), [
    { text: 'report.md', match: false },
  ]);
});

test('selectArtifactTreeKeyFiles and artifactTreeKeyAction preserve explorer ergonomics', () => {
  const keyFiles = selectArtifactTreeKeyFiles(SAMPLE);
  assert.deepEqual(
    keyFiles.map((k) => `${k.kind}:${SAMPLE[k.index]?.path}`),
    ['report:artifacts/report.md', 'diff:artifacts/diff.txt'],
  );
  const tree = buildArtifactTree(SAMPLE, NO_FILTER);
  const rows = flattenArtifactTreeRows(tree, (_key, sole) => sole);
  assert.deepEqual(artifactTreeKeyAction(rows, 0, 'ArrowDown'), { kind: 'focus', row: 1 });
  assert.deepEqual(artifactTreeKeyAction(rows, 1, 'ArrowRight'), { kind: 'toggle', row: 1 });
});
