import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  MAX_SAVED_PANEL_ENTRIES,
  panelStateKey,
  readPanelState,
  savePanelState,
} from './panel-state-storage.js';

const ME = 'operator';

const stored = new Map<string, string>();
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
const slot = (slotId: string) => ({ kind: 'slot' as const, slotId });
const chat = (sessionId: string) => ({
  kind: 'native' as const,
  executionNodeId: 'local',
  sessionId,
});

beforeEach(() => {
  stored.clear();
});

test('each slot keeps its own panels, and one choice leaves the others alone', () => {
  savePanelState(slot('a'), 'task', false, ME);
  savePanelState(slot('a'), 'run', true, ME);
  assert.deepEqual(readPanelState(slot('a'), ME), { task: false, run: true });
  assert.deepEqual(readPanelState(slot('b'), ME), {});
  assert.deepEqual(readPanelState(slot('a'), 'someone-else'), {});
});

test('an unreadable entry counts as never saved, and the next choice replaces it', () => {
  const key = panelStateKey(slot('a'), ME);
  for (const raw of ['{', 'null', '[]', '{"open":1,"savedAt":1}', '{"open":{"task":true}}']) {
    stored.set(key, raw);
    assert.deepEqual(readPanelState(slot('a'), ME), {}, raw);
  }
  stored.set(key, '{"open":{"task":"yes","run":true},"savedAt":1}');
  assert.deepEqual(readPanelState(slot('a'), ME), { run: true });
  stored.set(key, '{');
  savePanelState(slot('a'), 'task', true, ME);
  assert.deepEqual(readPanelState(slot('a'), ME), { task: true });
});

test('the oldest entries go first, and sessions never push out slots', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  savePanelState(slot('kept'), 'task', true, ME);
  stored.set('unrelated', 'x');
  for (let index = 0; index < MAX_SAVED_PANEL_ENTRIES; index += 1) {
    t.mock.timers.tick(1);
    savePanelState(chat(`s${index}`), 'workspace', true, ME);
  }
  t.mock.timers.tick(1);
  savePanelState(chat('s0'), 'workspace', false, ME);
  t.mock.timers.tick(1);
  savePanelState(chat('newest'), 'workspace', true, ME);
  assert.deepEqual(readPanelState(chat('s0'), ME), { workspace: false }, 'changed again since');
  assert.deepEqual(readPanelState(chat('s1'), ME), {}, 'the oldest is dropped');
  assert.deepEqual(readPanelState(chat('s2'), ME), { workspace: true });
  assert.deepEqual(readPanelState(slot('kept'), ME), { task: true });
  assert.equal(stored.size, MAX_SAVED_PANEL_ENTRIES + 2);
});

test('a choice the browser refuses to store lasts until the page reloads', (t) => {
  savePanelState(slot('full'), 'run', true, ME);
  savePanelState(slot('full'), 'history', true, ME);
  const blocked = t.mock.method(localStorage, 'setItem', () => {
    throw new Error('blocked');
  });
  savePanelState(slot('full'), 'task', true, undefined);
  assert.deepEqual(readPanelState(slot('full'), ME), { run: true, history: true, task: true });
  savePanelState(slot('full'), 'run', false, ME);
  assert.deepEqual(readPanelState(slot('full'), ME), { run: false, history: true, task: true });
  blocked.mock.restore();
  // Another tab saves a panel this one was not refused.
  const other = { savedAt: 1, open: { run: true, history: false } };
  stored.set(panelStateKey(slot('full'), ME), JSON.stringify(other));
  savePanelState(slot('full'), 'review', true, ME);
  const entry: unknown = JSON.parse(stored.get(panelStateKey(slot('full'), ME)) ?? '');
  assert.deepEqual(Object(entry).open, {
    run: false,
    history: false,
    task: true,
    review: true,
  });
});

test('a choice made before the owner is known goes to that owner, beside what they saved', () => {
  savePanelState(slot('a'), 'run', true, ME);
  savePanelState(slot('a'), 'task', true, undefined);
  assert.deepEqual(readPanelState(slot('a'), undefined), { task: true });
  assert.deepEqual(readPanelState(slot('a'), ME), { run: true, task: true });
  assert.deepEqual(readPanelState(slot('a'), 'someone-else'), {});
  assert.deepEqual(readPanelState(slot('a'), undefined), {});
});
