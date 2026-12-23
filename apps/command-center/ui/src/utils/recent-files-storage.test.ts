import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_RECENT_FILES,
  MAX_RECENT_OWNERS,
  noteRecentFile,
  readRecentFiles,
} from './recent-files-storage.js';

function useStorage(t: { after(done: () => void): void }): Map<string, string> {
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() {
        return values.size;
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  return values;
}

test('recent files are newest first, once each, bounded, and kept apart by owner and scope', (t) => {
  const values = useStorage(t);
  const slot = { kind: 'slot', slotId: 'a' } as const;
  for (let index = 0; index < MAX_RECENT_FILES + 5; index++)
    noteRecentFile(slot, `f${index}`, 'me');
  noteRecentFile(slot, 'f20', 'me');
  const paths = readRecentFiles(slot, 'me');
  assert.equal(paths.length, MAX_RECENT_FILES);
  assert.deepEqual(paths.slice(0, 2), ['f20', `f${MAX_RECENT_FILES + 4}`]);
  assert.deepEqual(readRecentFiles(slot, 'other'), []);
  assert.deepEqual(readRecentFiles({ kind: 'slot', slotId: 'b' }, 'me'), []);

  values.set('farmslot:recent-files:v1:me:slot:a', '{broken');
  assert.deepEqual(readRecentFiles(slot, 'me'), []);
  for (let index = 0; index < MAX_RECENT_OWNERS + 3; index++)
    noteRecentFile({ kind: 'slot', slotId: `s${index}` }, 'x', 'me');
  assert.equal(values.size, MAX_RECENT_OWNERS);
});
