import assert from 'node:assert/strict';
import fs, { rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { loadPersistedSessions } from './journal.js';
import { largeJournalEvent } from './large-journal.test-support.js';
import { readSession } from './session-control.js';
import { makeInfo, makeState, OWNER, writeJournal } from './session-state.test-support.js';

/** Journal bytes read while `work` runs. */
function bytesRead(t: TestContext, work: () => void): number {
  let bytes = 0;
  const { readSync } = fs;
  t.mock.method(fs, 'readSync', (...args: Parameters<typeof readSync>) => {
    const read = readSync(...args);
    bytes += read;
    return read;
  });
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  return bytes;
}

test('a live journal is read once for host startup and its first latest-turn read', (t) => {
  const state = makeState();
  t.after(() => rmSync(state.root, { recursive: true, force: true }));
  const info = makeInfo('live', { state: 'idle' });
  writeJournal(state, info, 6_000, (sequence) => largeJournalEvent(info.id, sequence));
  const { size } = fs.statSync(join(state.root, 'live.journal'));
  let page: ReturnType<typeof readSession> | undefined;
  const bytes = bytesRead(t, () => {
    loadPersistedSessions(state, () => {});
    page = readSession(state, OWNER, info.id, 0, -1);
  });
  assert.ok(bytes <= 1.1 * size, `read ${bytes} bytes of ${size}`);
  assert.equal(page?.events[0]?.sequence, 5_941, 'the last turn of 60 events');
  assert.equal(page?.cursor, 6_000);
});
