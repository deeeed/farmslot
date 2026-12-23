import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  clampWorkbenchShare,
  DEFAULT_WORKBENCH_PREFS,
  hasWorkbenchPrefs,
  readWorkbenchPrefs,
  saveWorkbenchPrefs,
  workbenchPrefsKey,
} from './workbench-prefs-storage.js';

const stored = new Map<string, string>();
let blocked = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (blocked) throw new Error('blocked');
      stored.set(key, value);
    },
  },
});

beforeEach(() => {
  stored.clear();
  blocked = false;
});

test('position and sizes are kept per route and per operator', () => {
  assert.equal(saveWorkbenchPrefs('slot', { dock: 'top' }, 'me'), true);
  saveWorkbenchPrefs('slot', { top: 0.3, sizes: { drawer: 600 } }, 'me');
  saveWorkbenchPrefs('native', { side: 0.7 }, 'me');
  assert.deepEqual(readWorkbenchPrefs('slot', 'me'), {
    ...DEFAULT_WORKBENCH_PREFS,
    dock: 'top',
    top: 0.3,
    sizes: { drawer: 600 },
  });
  assert.equal(readWorkbenchPrefs('native', 'me').side, 0.7);
  assert.deepEqual(readWorkbenchPrefs('slot', 'someone-else'), DEFAULT_WORKBENCH_PREFS);
  assert.equal(hasWorkbenchPrefs('slot', 'someone-else'), false);
});

test('unreadable or impossible values count as never saved', () => {
  stored.set(workbenchPrefsKey('me'), '{');
  assert.deepEqual(readWorkbenchPrefs('slot', 'me'), DEFAULT_WORKBENCH_PREFS);
  stored.set(
    workbenchPrefsKey('me'),
    JSON.stringify({ slot: { dock: 'closed', side: 9, top: 'x', sizes: { drawer: -1, a: 'b' } } }),
  );
  assert.deepEqual(readWorkbenchPrefs('slot', 'me'), { ...DEFAULT_WORKBENCH_PREFS, side: 0.8 });
  assert.equal(clampWorkbenchShare(Number.NaN), 0.5);
});

test('what cannot be stored holds until the page reloads, and is stored when it can be', () => {
  blocked = true;
  assert.equal(saveWorkbenchPrefs('runs', { side: 0.6 }, 'me'), false);
  assert.equal(readWorkbenchPrefs('runs', 'me').side, 0.6);
  assert.equal(readWorkbenchPrefs('runs', 'someone-else').side, 0.5, 'and only for its owner');
  blocked = false;
  assert.equal(saveWorkbenchPrefs('runs', { dock: 'split' }, 'me'), true);
  const saved = JSON.parse(stored.get(workbenchPrefsKey('me')) ?? '');
  assert.deepEqual(saved.runs, { side: 0.6, dock: 'split' });
});
