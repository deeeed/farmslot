import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { SlotViewPanelTarget } from './slot-view-panel-state.js';
import { clearLinkedRecipeSelection, slotViewHash } from './slot-view-url-state.js';

const ME = 'operator';

const stored = new Map<string, string>();
// The gateway client connects from a browser as it loads; the owner is passed in instead.
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
const location = { hash: '' };
Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
Object.defineProperty(globalThis, 'history', {
  configurable: true,
  value: {
    replaceState: (_state: unknown, _title: string, hash: string) => (location.hash = hash),
  },
});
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
const {
  restoreSlotViewPanels,
  restoreSlotViewPanelsForOwner,
  setSlotViewPanelOpen,
  syncSlotViewPanelsWithUrl,
} = await import('./slot-view-panel-state.js');

/** A view as a page load or slot switch builds it. */
function visit(slotId: string, query = '', scope: string | undefined = ME): SlotViewPanelTarget {
  location.hash = `#slot/${slotId}${query}`;
  const view: SlotViewPanelTarget = {
    slotId,
    _taskPanelOpen: false,
    _resourcePanelOpen: false,
    _runPanelOpen: false,
    _reviewPanelOpen: false,
    _reviewFullWidth: false,
    _urlOpenedPanels: new Set(),
  };
  restoreSlotViewPanels(view, scope);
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
});

test('panels start closed, and each slot returns to what the operator chose there', () => {
  const view = visit('a');
  assert.deepEqual(open(view), []);
  for (const panel of ['task', 'resource', 'run', 'review'] as const)
    setSlotViewPanelOpen(view, panel, true, ME);
  setSlotViewPanelOpen(view, 'task', false, ME);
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
    ['?recipeViewer=0', []],
    ['?runId=run-1&contextId=worker', []],
  ] as const) {
    assert.deepEqual(open(visit('a', query)), panels, query);
    assert.deepEqual(open(visit('a')), [], `${query} is not saved`);
  }
  // Another choice made during the visit does not save the panel the address opened.
  setSlotViewPanelOpen(visit('a', '?resource=metro'), 'task', true, ME);
  assert.deepEqual(open(visit('a')), ['task']);
});

test('leaving an address closes only what it opened', () => {
  const view = visit('a', '?resource=metro');
  setSlotViewPanelOpen(view, 'run', true, ME);
  location.hash = '#slot/a';
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), ['run']);
  location.hash = '#slot/a?reviewDrawer=recipe';
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), ['run', 'review']);
  // The operator takes it over; it stays when the address moves on.
  setSlotViewPanelOpen(view, 'review', true, ME);
  location.hash = '#slot/a?file=x.ts';
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), ['run', 'review']);
});

test('choices survive an address change when nothing can be stored', (t) => {
  t.mock.method(localStorage, 'setItem', () => {
    throw new Error('blocked');
  });
  const view = visit('a');
  setSlotViewPanelOpen(view, 'task', true, ME);
  location.hash = '#slot/a?file=x.ts';
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), ['task']);
});

test('an address change leaves this tab as it is when another tab chose differently', () => {
  const view = visit('a');
  setSlotViewPanelOpen(view, 'task', true, ME);
  setSlotViewPanelOpen(visit('a'), 'task', false, ME);
  location.hash = '#slot/a?file=x.ts';
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), ['task']);
});

test('saved panels appear once their owner is known, and stay through a reconnect', () => {
  setSlotViewPanelOpen(visit('a'), 'task', true, ME);
  const view = visit('a');
  view._panelScope = undefined;
  view._taskPanelOpen = false;
  restoreSlotViewPanelsForOwner(view, ME);
  assert.deepEqual(open(view), ['task']);
  restoreSlotViewPanelsForOwner(view, undefined);
  assert.deepEqual(open(view), ['task']);
  restoreSlotViewPanelsForOwner(view, 'someone-else');
  assert.deepEqual(open(view), []);
});

test('a drawer that closes is no longer maximized, so the editor is back', () => {
  const closings: Array<(view: SlotViewPanelTarget) => void> = [
    (view) => setSlotViewPanelOpen(view, 'review', false, ME),
    (view) => {
      location.hash = '#slot/a';
      syncSlotViewPanelsWithUrl(view, ME);
    },
    (view) => {
      view.slotId = 'b';
      location.hash = '#slot/b';
      restoreSlotViewPanels(view, ME);
    },
  ];
  for (const close of closings) {
    const view = visit('a', '?reviewDrawer=recipe');
    view._reviewFullWidth = true;
    close(view);
    assert.deepEqual([view._reviewPanelOpen, view._reviewFullWidth], [false, false]);
  }
});

test('closing a panel takes its items out of the address at once, and nothing else', () => {
  const query =
    '?runId=r&file=slow.ts&resource=metro&recipeRun=x&recipeViewer=1&reviewDrawer=recipe';
  const view = visit('a', query);
  setSlotViewPanelOpen(view, 'review', false, ME);
  assert.equal(location.hash, '#slot/a?runId=r&file=slow.ts&resource=metro');
  setSlotViewPanelOpen(view, 'resource', false, ME);
  assert.equal(location.hash, '#slot/a?runId=r&file=slow.ts');
  // The file arrives late and reads the address again.
  syncSlotViewPanelsWithUrl(view, ME);
  assert.deepEqual(open(view), []);
});

test('picking a node or a recipe ends what a link named below it, and keeps the run', () => {
  const link = '?recipeRun=r&recipeDependency=d&recipeNode=n&recipeEvidenceMode=node';
  location.hash = `#slot/a${link}&recipeArtifact=x`;
  clearLinkedRecipeSelection('a', 'artifact');
  assert.equal(location.hash, `#slot/a${link}`);
  clearLinkedRecipeSelection('a', 'node');
  assert.equal(location.hash, '#slot/a?recipeRun=r&recipeDependency=d');
  clearLinkedRecipeSelection('a', 'recipe');
  assert.equal(location.hash, '#slot/a?recipeRun=r');
});

test('a drawer opened by its address keeps an address that opens it', () => {
  const at = (state: object) => slotViewHash({ slotId: 'a', ...state });
  assert.equal(at({ reviewDrawerVisit: true }), '#slot/a?reviewDrawer=primary');
  assert.equal(at({ reviewDrawerVisit: true, recipeRun: 'x' }), '#slot/a?recipeRun=x');
  assert.equal(at({ reviewDrawerVisit: false }), '#slot/a');
});
