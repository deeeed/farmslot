import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WorkspaceLockedError } from './onboarding-lock.js';
import { tryPoolFileLock, withPoolFileLock } from './pool-lock.js';

test('writers of one pool file take turns, also through a link, and never block the event loop', async (t) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pool-lock-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'pool.json');
  const link = path.join(dir, 'linked.json');
  writeFileSync(file, '{}');
  symlinkSync(file, link);
  const release = tryPoolFileLock(file);
  assert.throws(() => tryPoolFileLock(link), WorkspaceLockedError);
  let ticked = false;
  setTimeout(() => {
    ticked = true;
    release();
  }, 60);
  const wrote = await withPoolFileLock(link, async () => ticked);
  assert.equal(wrote, true, 'the write waited, and the timer that ended the wait could run');
  await assert.rejects(
    withPoolFileLock(file, () => Promise.reject(new Error('disk full'))),
    /disk full/,
  );
  assert.equal(existsSync(`${file}.lock`), false, 'a failed write releases the lock');
});
