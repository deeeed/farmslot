import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NativeHostKeeper, nativeHostPresence } from './host-keeper.js';
import { processStartIdentity } from './storage.js';

const write = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
/** The PID of a process that has ended. */
const endedPid = () => spawnSync('/usr/bin/true').pid;

function home(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'native-host-keeper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const socket = join(root, 'socket');
  return {
    root,
    /** Files as a supervisor writes them while `pid` runs a ready host. */
    host(pid: number, identity?: string) {
      writeFileSync(join(root, 'host.log'), '');
      mkdirSync(join(root, 'lock'), { recursive: true });
      write(join(root, 'lock', 'owner.json'), { pid, identity });
      write(join(root, 'host.json'), { pid, socket });
      write(join(root, 'ready.json'), { pid });
      writeFileSync(socket, '');
    },
    remove: (...names: string[]) => {
      for (const name of names) rmSync(join(root, name), { recursive: true, force: true });
    },
  };
}

test('a host is gone after a clean stop and after a kill, not while its supervisor runs', (t) => {
  const { root, host, remove } = home(t);
  assert.equal(nativeHostPresence(root), 'none', 'a home that never had a host');

  const identity = processStartIdentity(process.pid);
  host(process.pid, identity);
  assert.equal(nativeHostPresence(root), 'running');
  remove('ready.json');
  assert.equal(nativeHostPresence(root), 'changing', 'starting, or stopping its runners');
  remove('host.json');
  assert.equal(nativeHostPresence(root), 'changing', 'stopped, with the lock still held');
  remove('lock');
  assert.equal(nativeHostPresence(root), 'gone', 'stopped cleanly');

  host(endedPid(), identity);
  assert.equal(nativeHostPresence(root), 'gone', 'killed: its files are unchanged');
  host(process.pid, 'Thu Jan  1 00:00:00 1970');
  remove('ready.json');
  assert.equal(nativeHostPresence(root), 'gone', 'its PID now belongs to another process');
});

test('the keeper starts a lost host once, and leaves a running one alone', async (t) => {
  const { root, host } = home(t);
  const logs: string[] = [];
  let starts = 0;
  const client = {
    root,
    warm: async () => {
      starts += 1;
      host(process.pid);
    },
  };
  const keeper = new NativeHostKeeper(client, { onLog: (_level, message) => logs.push(message) });
  host(endedPid());
  await Promise.all([keeper.check(), keeper.check()]);
  await keeper.check();
  assert.equal(starts, 1);
  assert.deepEqual(logs, ['[native] the native host was gone; started it again']);
});

test('a host that fails or dies at each start is retried less and less often', async (t) => {
  const { root, host } = home(t);
  let now = 0;
  const starts: number[] = [];
  let fail = true;
  const client = {
    root,
    warm: async () => {
      starts.push(now / 1000);
      if (fail) throw new Error('no host');
      host(endedPid());
    },
  };
  const warnings: string[] = [];
  const keeper = new NativeHostKeeper(client, {
    now: () => now,
    onLog: (level, message) => level === 'warn' && warnings.push(message),
  });
  host(endedPid());
  const until = async (seconds: number) => {
    for (; now <= seconds * 1000; now += 15_000) await keeper.check();
  };
  await until(100);
  fail = false;
  await until(2_000);
  assert.deepEqual(starts, [0, 15, 45, 90, 180, 270, 435, 765, 1365, 1965]);
  assert.deepEqual(
    warnings,
    Array(4).fill('[native] could not bring the native host back: no host'),
  );

  // One that then ran for a while is back at once, and so is the next; only then do waits start.
  host(process.pid);
  now = 5_900_000;
  await keeper.check();
  host(endedPid());
  now = 6_000_000;
  starts.length = 0;
  await until(6_040);
  assert.deepEqual(starts, [6_000, 6_015, 6_030]);
});

test('a stopped keeper checks no more', async (t) => {
  const { root, host } = home(t);
  let starts = 0;
  const keeper = new NativeHostKeeper(
    { root, warm: async () => void (starts += 1) },
    { checkMs: 5, onLog: () => {} },
  );
  host(process.pid);
  keeper.start();
  keeper.stop();
  host(endedPid());
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(starts, 0);
});
