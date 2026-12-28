import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  clampIdeSize,
  ideSizeForKey,
  panelDock,
  panelTool,
  slotTabArea,
} from './slot-view-ide-model.js';

test('every tab has one place', () => {
  const area = (kind: string) => slotTabArea({ kind });
  for (const kind of ['files', 'search', 'changes', 'branch', 'info'])
    assert.equal(area(kind), 'sidebar', kind);
  for (const kind of ['file', 'diff', 'external-file', 'drop', 'run-step'])
    assert.equal(area(kind), 'editor', kind);
  for (const kind of ['task', 'problems', 'comments', 'gate', 'history', 'host-terminal'])
    assert.equal(area(kind), 'panel', kind);
  assert.equal(area('device'), 'streams');
  assert.equal(panelTool('gone'), 'session', 'a tool saved by another version is the chat');
});

test('a panel docks left, right or below, and right when a saved dock is unknown', () => {
  assert.deepEqual(['left', 'right', 'bottom', 'top', undefined].map(panelDock), [
    'left',
    'right',
    'bottom',
    'right',
    'right',
  ]);
});

test('arrows move the divider the way they point, within the limits', () => {
  assert.equal(ideSizeForKey('sidebar', 280, 'ArrowRight', 1), 300);
  assert.equal(ideSizeForKey('right', 440, 'ArrowRight', -1), 420);
  assert.equal(ideSizeForKey('left', 440, 'ArrowRight', 1), 460);
  assert.equal(ideSizeForKey('bottom', 300, 'ArrowUp', -1), 320);
  assert.equal(ideSizeForKey('bottom', 300, 'ArrowRight', -1), undefined);
  assert.equal(ideSizeForKey('split', 78, 'ArrowRight', 1), 80);
  assert.equal(ideSizeForKey('sidebar', 400, 'Enter', 1), 280);
  assert.equal(clampIdeSize('sidebar', Number.NaN), 280);
});
