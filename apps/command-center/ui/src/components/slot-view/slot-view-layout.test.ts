import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { readSavedContext } from '../../utils/panel-state-storage.js';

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

beforeEach(() => {
  stored.clear();
  blocked = false;
});

test('the former sizes and contexts move once to the first operator, and their key goes', () => {
  const layout = {
    pinnedHeight: 260,
    selectedAgentContextIds: { a: 'reviewer', b: 7 },
  };
  stored.set(LAYOUT, JSON.stringify(layout));
  importRetiredSlotViewLayout('me');
  assert.deepEqual(readSlotViewSizes('me'), { pinned: 260 });
  assert.equal(readSavedContext({ kind: 'slot', slotId: 'a' }, 'me'), 'reviewer');
  assert.equal(stored.has(LAYOUT), false);

  // A second import, for example from a restored backup, changes no choice made since.
  saveSlotViewSizes({ pinned: 100 }, 'me');
  stored.set(LAYOUT, JSON.stringify(layout));
  importRetiredSlotViewLayout('me');
  assert.deepEqual(readSlotViewSizes('me'), { pinned: 100 });
  assert.equal(stored.has(LAYOUT), false);
});

test('a layout that cannot be moved stays for the next visit', () => {
  stored.set(LAYOUT, JSON.stringify({ pinnedHeight: 260 }));
  blocked = true;
  importRetiredSlotViewLayout('blocked-me');
  assert.equal(stored.has(LAYOUT), true);
});

test('an unreadable layout is removed', () => {
  stored.set(LAYOUT, '{');
  importRetiredSlotViewLayout('other');
  assert.equal(stored.size, 0);
});
