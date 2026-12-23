import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  allTabs,
  closeTab,
  EMPTY_WORKBENCH,
  focusTab,
  mergePanes,
  openTab,
  readWorkbench,
  replaceTab,
  savedWorkbench,
  showNamedTabs,
  type WorkbenchState,
  type WorkbenchTab,
} from './workbench-model.js';

const file = (ref: string, preview = false): WorkbenchTab => ({
  kind: 'file',
  ref,
  ...(preview ? { preview } : {}),
});
const refs = (state: WorkbenchState) => state.panes.map(({ tabs }) => tabs.map(({ ref }) => ref));
const active = (state: WorkbenchState) => state.panes.map((pane) => pane.active);

/** Files a and b in the first pane, c in the second, which has the focus. */
const twoPanes = focusTab(
  openTab(openTab(openTab(EMPTY_WORKBENCH, file('a')), file('b')), file('c'), 1),
  'file:c',
);

test('an open tab is shown where it is, never opened twice', () => {
  const again = openTab(twoPanes, file('a'), 1);
  assert.deepEqual(refs(again), [['a', 'b'], ['c']]);
  assert.deepEqual([active(again)[0], again.focused], ['file:a', 0]);
  // A file and its diff are the same item.
  const diff = openTab(twoPanes, { kind: 'diff', ref: 'a' });
  assert.deepEqual(refs(diff), [['a', 'b'], ['c']]);
  assert.equal(diff.panes[0].tabs[0]?.kind, 'diff');
});

test('a preview gives way to the next one in its pane, a kept tab does not', () => {
  const previewed = openTab(openTab(EMPTY_WORKBENCH, file('a', true)), file('b', true));
  assert.deepEqual(refs(previewed), [['b'], []]);
  const kept = openTab(openTab(previewed, file('b')), file('c', true));
  assert.deepEqual(refs(kept), [['b', 'c'], []]);
  assert.deepEqual(refs(openTab(kept, file('d', true), 1)), [['b', 'c'], ['d']]);
});

test('leaving split keeps every tab, and shows the one that was looked at', () => {
  const merged = mergePanes(twoPanes);
  assert.deepEqual(refs(merged), [['a', 'b', 'c'], []]);
  assert.deepEqual([active(merged)[0], merged.focused, merged.open], ['file:c', 0, true]);
  assert.equal(mergePanes(merged), merged);
  const previews = openTab(openTab(EMPTY_WORKBENCH, file('p', true), 0), file('q', true), 1);
  const next = openTab(mergePanes(previews), file('r', true));
  assert.deepEqual(refs(next)[0], ['p', 'r'], 'only the preview on screen gives way');
});

test('closing a tab shows its neighbour; the last one closes the workbench', () => {
  const rest = closeTab(twoPanes, 'file:b');
  assert.deepEqual(active(rest), ['file:a', 'file:c']);
  const first = closeTab(twoPanes, 'file:c');
  assert.deepEqual([first.focused, first.open], [0, true], 'the pane that still has tabs');
  const none = closeTab(closeTab(first, 'file:a'), 'file:b');
  assert.deepEqual([allTabs(none).length, none.open], [0, false]);
  assert.equal(closeTab(twoPanes, 'file:z'), twoPanes);
});

test('a replaced tab keeps its place, and swallows a twin', () => {
  const moved = replaceTab(twoPanes, 'file:b', file('d'));
  assert.deepEqual([refs(moved), active(moved)[0]], [[['a', 'd'], ['c']], 'file:d']);
  assert.deepEqual(refs(replaceTab(twoPanes, 'file:a', file('c'))), [['c', 'b'], []]);
});

test('an address shows its items, and leaves alone what is on screen already', () => {
  assert.equal(showNamedTabs(twoPanes, [file('b'), file('c')], true), twoPanes);
  const named = showNamedTabs(EMPTY_WORKBENCH, [file('x'), file('y')], true);
  assert.deepEqual([refs(named), named.focused], [[['x'], ['y']], 0]);
  assert.deepEqual(refs(showNamedTabs(EMPTY_WORKBENCH, [file('x'), file('y')], false)), [
    ['y', 'x'],
    [],
  ]);
  const both = showNamedTabs(twoPanes, [file('b'), file('a')], true);
  assert.deepEqual(active(both), ['file:b', 'file:a'], 'two items of one pane are both shown');
  const moved = showNamedTabs(openTab(EMPTY_WORKBENCH, file('y')), [file('x'), file('y')], true);
  assert.deepEqual(active(moved), ['file:x', 'file:y']);
  const closed = { ...twoPanes, open: false };
  assert.equal(showNamedTabs(closed, [], true), closed);
  assert.equal(showNamedTabs(closed, [file('b')], true).open, true);
});

test('what is saved reads back, and anything unreadable is left out', () => {
  const state = openTab(twoPanes, file('p', true));
  assert.deepEqual(readWorkbench(JSON.parse(JSON.stringify(savedWorkbench(state)))), state);
  for (const value of [null, 'x', [], {}, { panes: 'x' }])
    assert.equal(readWorkbench(value), undefined);
  const damaged = readWorkbench(
    {
      open: true,
      focused: 1,
      panes: [
        { active: 'file:gone', tabs: [file('a'), 7, file('a'), { kind: 'old', ref: '' }] },
        null,
      ],
    },
    ({ kind }) => kind !== 'old',
  );
  assert.deepEqual(damaged && [refs(damaged), active(damaged), damaged.focused], [
    [['a'], []],
    ['file:a', ''],
    0,
  ]);
  assert.equal(readWorkbench({ open: true, panes: [] })?.open, false, 'nothing left to show');
});
