import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

let principal: string | undefined = 'operator';
mock.module('../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => principal,
    getResourceWorkspaceKey: () => undefined,
  },
});
const { MAX_SAVED_PANEL_ENTRIES, panelStateKey, readPanelState, savePanelState } =
  await import('./panel-state-storage.js');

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
  principal = 'operator';
});

test('each slot keeps its own panels, and one choice leaves the others alone', () => {
  savePanelState(slot('a'), 'task', false);
  savePanelState(slot('a'), 'run', true);
  assert.deepEqual(readPanelState(slot('a')), { task: false, run: true });
  assert.deepEqual(readPanelState(slot('b')), {});
  principal = 'someone-else';
  assert.deepEqual(readPanelState(slot('a')), {});
});

test('an unreadable entry counts as never saved, and the next choice replaces it', () => {
  const key = panelStateKey(slot('a'));
  for (const raw of ['{', 'null', '[]', '{"open":1,"savedAt":1}', '{"open":{"task":true}}']) {
    stored.set(key, raw);
    assert.deepEqual(readPanelState(slot('a')), {}, raw);
  }
  stored.set(key, '{"open":{"task":"yes","run":true},"savedAt":1}');
  assert.deepEqual(readPanelState(slot('a')), { run: true });
  stored.set(key, '{');
  savePanelState(slot('a'), 'task', true);
  assert.deepEqual(readPanelState(slot('a')), { task: true });
});

test('the oldest entries go first, and sessions never push out slots', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  savePanelState(slot('kept'), 'task', true);
  stored.set('unrelated', 'x');
  for (let index = 0; index < MAX_SAVED_PANEL_ENTRIES; index += 1) {
    t.mock.timers.tick(1);
    savePanelState(chat(`s${index}`), 'workspace', true);
  }
  t.mock.timers.tick(1);
  savePanelState(chat('s0'), 'workspace', false);
  t.mock.timers.tick(1);
  savePanelState(chat('newest'), 'workspace', true);
  assert.deepEqual(readPanelState(chat('s0')), { workspace: false }, 'changed again since');
  assert.deepEqual(readPanelState(chat('s1')), {}, 'the oldest is dropped');
  assert.deepEqual(readPanelState(chat('s2')), { workspace: true });
  assert.deepEqual(readPanelState(slot('kept')), { task: true });
  assert.equal(stored.size, MAX_SAVED_PANEL_ENTRIES + 2);
});
