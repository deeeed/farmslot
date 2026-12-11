import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { acquireGatewaySingletonLock } from './singleton-lock.js';

const lockFixture = (t: test.TestContext) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gateway-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'state', 'gateway.lock');
};

test('the gateway takes the lock, and releasing it removes only its own lock', (t) => {
  const lock = lockFixture(t);
  const release = acquireGatewaySingletonLock('/farm', 7777, lock);
  assert.equal(readFileSync(lock, 'utf8'), `${process.pid}\n`);
  release();
  assert.equal(existsSync(lock), false);

  const releaseAgain = acquireGatewaySingletonLock('/farm', 7777, lock);
  writeFileSync(lock, '1\n'); // another owner took it over meanwhile
  releaseAgain();
  assert.equal(readFileSync(lock, 'utf8'), '1\n');
});

test('a lock held by a live process refuses a second gateway', (t) => {
  const lock = lockFixture(t);
  acquireGatewaySingletonLock('/farm', 7777, lock);
  // The parent process is alive and is not this one.
  writeFileSync(lock, `${process.ppid}\n`);
  assert.throws(
    () => acquireGatewaySingletonLock('/farm', 7801, lock),
    new RegExp(`Gateway already running for /farm on port 7801 \\(pid ${process.ppid}\\)`),
  );
});

test('a lock left by a dead process is taken over', (t) => {
  const lock = lockFixture(t);
  acquireGatewaySingletonLock('/farm', 7777, lock);
  // A pid that has exited: the child is reaped before the lock names it.
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  // A spawn that failed has no pid to stand in for a dead owner.
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0);
  assert.ok(child.pid > 0);
  writeFileSync(lock, `${child.pid}\n`);
  acquireGatewaySingletonLock('/farm', 7777, lock);
  assert.equal(readFileSync(lock, 'utf8'), `${process.pid}\n`);
});
