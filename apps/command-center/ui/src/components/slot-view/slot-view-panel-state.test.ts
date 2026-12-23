import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { SlotViewPanelTarget } from './slot-view-panel-state.js';

let principal: string | undefined = 'operator';
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => principal,
    getResourceWorkspaceKey: () => undefined,
  },
});
const {
  restoreSlotViewPanels,
  restoreSlotViewPanelsForOwner,
  setSlotViewPanelOpen,
  syncSlotViewPanelsWithUrl,
} = await import('./slot-view-panel-state.js');

const stored = new Map<string, string>();
const location = { hash: '' };
Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return stored.size;
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

/** A view as a page load or slot switch builds it. */
function visit(slotId: string, query = ''): SlotViewPanelTarget {
  location.hash = `#slot/${slotId}${query}`;
  const view: SlotViewPanelTarget = {
    slotId,
    _taskPanelOpen: false,
    _resourcePanelOpen: false,
    _runPanelOpen: false,
    _reviewPanelOpen: false,
    _urlOpenedPanels: new Set(),
  };
  restoreSlotViewPanels(view);
  return view;
}
const open = (view: SlotViewPanelTarget) =>
  [
    view._taskPanelOpen && 'task',
    view._resourcePanelOpen && 'resource',
    view._runPanelOpen && 'run',
    view._reviewPanelOpen && 'review',
  ].filter(Boolean);

beforeEach(() => {
  stored.clear();
  principal = 'operator';
});

test('panels start closed, and each slot returns to what the operator chose there', () => {
  const view = visit('a');
  assert.deepEqual(open(view), []);
  for (const panel of ['task', 'resource', 'run', 'review'] as const)
    setSlotViewPanelOpen(view, panel, true);
  setSlotViewPanelOpen(view, 'task', false);
  assert.deepEqual(open(visit('a')), ['resource', 'run', 'review']);
  assert.deepEqual(open(visit('b')), []);
});

test('an address opens what it names for that visit only', () => {
  for (const [query, panels] of [
    ['?resource=metro', ['resource']],
    ['?recipeRun=r1', ['review']],
    ['?recipeArtifact=a.png', ['review']],
    ['?recipeViewer=1', ['review']],
    ['?reviewDrawer=primary', ['review']],
    ['?runId=run-1&contextId=worker', []],
  ] as const) {
    assert.deepEqual(open(visit('a', query)), panels, query);
    assert.deepEqual(open(visit('a')), [], `${query} is not saved`);
  }
  // Another choice made during the visit does not save the panel the address opened.
  setSlotViewPanelOpen(visit('a', '?resource=metro'), 'task', true);
  assert.deepEqual(open(visit('a')), ['task']);
});

test('leaving an address closes only what it opened', () => {
  const view = visit('a', '?resource=metro');
  setSlotViewPanelOpen(view, 'run', true);
  location.hash = '#slot/a';
  syncSlotViewPanelsWithUrl(view);
  assert.deepEqual(open(view), ['run']);
  location.hash = '#slot/a?reviewDrawer=recipe';
  syncSlotViewPanelsWithUrl(view);
  assert.deepEqual(open(view), ['run', 'review']);
  // The operator takes it over; it stays when the address moves on.
  setSlotViewPanelOpen(view, 'review', true);
  location.hash = '#slot/a?file=x.ts';
  syncSlotViewPanelsWithUrl(view);
  assert.deepEqual(open(view), ['run', 'review']);
});

test('choices survive an address change when nothing can be stored', (t) => {
  t.mock.method(localStorage, 'setItem', () => {
    throw new Error('blocked');
  });
  const view = visit('a');
  setSlotViewPanelOpen(view, 'task', true);
  location.hash = '#slot/a?file=x.ts';
  syncSlotViewPanelsWithUrl(view);
  assert.deepEqual(open(view), ['task']);
});

test('saved panels appear once their owner is known, and stay through a reconnect', () => {
  setSlotViewPanelOpen(visit('a'), 'task', true);
  principal = undefined;
  const view = visit('a');
  assert.deepEqual(open(view), []);
  principal = 'operator';
  restoreSlotViewPanelsForOwner(view);
  assert.deepEqual(open(view), ['task']);
  principal = undefined;
  restoreSlotViewPanelsForOwner(view);
  assert.deepEqual(open(view), ['task']);
});
