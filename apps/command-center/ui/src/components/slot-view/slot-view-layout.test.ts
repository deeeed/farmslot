import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { readSavedContext } from '../../utils/panel-state-storage.js';
import { readWorkbenchPrefs } from '../../utils/workbench-prefs-storage.js';

import {
  importRetiredSlotViewLayout,
  readSlotViewSizes,
  RETIRED_LAYOUT_KEYS,
  saveSlotViewSizes,
} from './slot-view-layout.js';

const stored = new Map<string, string>();
let blocked = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return stored.size;
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error('blocked');
      stored.set(key, value);
    },
    removeItem: (key: string) => void stored.delete(key),
  },
});
const [LAYOUT = ''] = RETIRED_LAYOUT_KEYS;
const SCREEN = { width: 1600, height: 1000 };

beforeEach(() => {
  stored.clear();
  blocked = false;
});

test('the former sizes and contexts move once to the first operator, and their key goes', () => {
  const layout = {
    reviewPanelWidth: 800,
    pinnedHeight: 200,
    terminalHeight: 400,
    selectedAgentContextIds: { a: 'reviewer', b: 7 },
  };
  stored.set(LAYOUT, JSON.stringify(layout));
  importRetiredSlotViewLayout('me', SCREEN);
  const prefs = readWorkbenchPrefs('slot', 'me');
  assert.deepEqual([prefs.dock, prefs.side, prefs.top], ['side', 0.5, 0.6]);
  assert.deepEqual(readSlotViewSizes('me'), { drawer: 800, pinned: 200 });
  assert.equal(readSavedContext({ kind: 'slot', slotId: 'a' }, 'me'), 'reviewer');
  assert.equal(stored.has(LAYOUT), false);

  // A second import, for example from a restored backup, changes no choice made since.
  saveSlotViewSizes({ drawer: 500, pinned: 100 }, 'me');
  stored.set(LAYOUT, JSON.stringify(layout));
  importRetiredSlotViewLayout('me', SCREEN);
  assert.deepEqual(readSlotViewSizes('me'), { drawer: 500, pinned: 100 });
  assert.equal(stored.has(LAYOUT), false);
});

test('a layout that cannot be moved stays for the next visit', () => {
  stored.set(LAYOUT, JSON.stringify({ reviewPanelWidth: 700 }));
  blocked = true;
  importRetiredSlotViewLayout('blocked-me', SCREEN);
  assert.equal(stored.has(LAYOUT), true);
});

test('an unreadable layout is removed', () => {
  stored.set(LAYOUT, '{');
  importRetiredSlotViewLayout('other', SCREEN);
  assert.equal(stored.size, 0);
});
