const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { taskLock } = require('../scripts/task-lock.cjs');

// Two waiters both see a dead owner's token. The first clears it and takes the lock; the second
// then clears what it saw, which must not remove the first one's lock.
test("a stale owner cleared by two waiters never removes the successor's lock", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-task-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.test.lock');
  const lock = taskLock(file, { kind: 'test lock' });
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  }).stdout;
  mkdirSync(file);
  writeFileSync(path.join(file, `${dead}-stale`), '');
  const seenByFirst = readdirSync(file);
  const seenBySecond = readdirSync(file);
  for (const token of seenByFirst) lock.release(token);
  const first = lock.acquire(0);
  assert.ok(first, 'the first waiter takes the cleared lock');
  for (const token of seenBySecond) lock.release(token);
  assert.deepEqual(readdirSync(file), [first]);
  assert.equal(lock.acquire(0), null, 'the second waiter waits for the live owner');
  lock.release(first);
  assert.equal(existsSync(file), false);
});
