import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { SlotViewPanelTarget } from './slot-view-panel-state.js';

const ME = 'operator';

const stored = new Map<string, string>();
// The gateway client connects from a browser as it loads; the owner is passed in instead.
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: { innerWidth: 1600, innerHeight: 1000 },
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
const { restoreSlotViewPanels, restoreSlotViewPanelsForOwner, setSlotViewRunPanelOpen } =
  await import('./slot-view-panel-state.js');

/** A view as a page load or slot switch builds it. */
function visit(slotId: string): SlotViewPanelTarget {
  const view: SlotViewPanelTarget = {
    slotId,
    _runPanelOpen: false,
    _sections: {},
    _selectedAgentContextId: 'primary',
    _pinnedHeight: 0,
  };
  restoreSlotViewPanels(view, ME);
  return view;
}

beforeEach(() => {
  stored.clear();
});

test("the run's steps start closed, and each slot returns to what the operator chose there", () => {
  const view = visit('a');
  assert.equal(view._runPanelOpen, false);
  setSlotViewRunPanelOpen(view, true, ME);
  assert.equal(visit('a')._runPanelOpen, true);
  assert.equal(visit('b')._runPanelOpen, false);
  setSlotViewRunPanelOpen(view, false, ME);
  assert.equal(visit('a')._runPanelOpen, false);
});

test('a choice holds for the visit when nothing can be stored', (t) => {
  t.mock.method(localStorage, 'setItem', () => {
    throw new Error('blocked');
  });
  const view = visit('a');
  setSlotViewRunPanelOpen(view, true, ME);
  assert.equal(view._runPanelOpen, true);
});

test('saved panels appear once their owner is known, and stay through a reconnect', () => {
  setSlotViewRunPanelOpen(visit('a'), true, ME);
  const view = visit('a');
  view._panelScope = undefined;
  view._runPanelOpen = false;
  restoreSlotViewPanelsForOwner(view, ME);
  assert.equal(view._runPanelOpen, true);
  restoreSlotViewPanelsForOwner(view, undefined);
  assert.equal(view._runPanelOpen, true);
  restoreSlotViewPanelsForOwner(view, 'someone-else');
  assert.equal(view._runPanelOpen, false);
});
