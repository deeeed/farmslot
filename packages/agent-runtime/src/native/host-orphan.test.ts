import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { stopOrphanedHost } from './host-orphan.js';
import { processStartIdentity } from './storage.js';

const write = (file: string, value: unknown) =>
  writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });

/** A home as a killed supervisor leaves it, and the processes it names. */
async function orphanedHome(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'native-host-orphan-'));
  const children: ChildProcess[] = [];
  t.after(() => {
    for (const child of children) child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  const start = async () => {
    // Its own process group, as a host or a server that a runner left behind has.
    const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    children.push(child);
    await once(child, 'spawn');
    return { child, pid: child.pid!, identity: processStartIdentity(child.pid!) };
  };
  const host = await start();
  const server = await start();
  const gone = spawnSync('/usr/bin/true').pid;
  mkdirSync(join(root, 'lock'));
  mkdirSync(join(root, 'sessions'));
  write(join(root, 'lock', 'owner.json'), { pid: gone, identity: 'Thu Jan  1 00:00:00 1970' });
  write(join(root, 'worker.json'), { pid: host.pid, identity: host.identity });
  write(join(root, 'cleanup.json'), { hostPid: host.pid, state: 'pending' });
  const journal = (identity: string) =>
    write(join(root, 'sessions', 'one.journal'), {
      info: { generation: 'one', hostPid: host.pid, processPid: gone },
      processes: [{ pid: server.pid, parent: 1, group: server.pid, identity }],
    });
  journal(server.identity);
  return { root, host, server, journal };
}

const stopped = (child: ChildProcess) => child.signalCode !== null;

test(
  'an orphaned host is stopped with a process its session left behind',
  { timeout: 5_000 },
  async (t) => {
    const { root, host, server } = await orphanedHome(t);
    const logs: string[] = [];
    const ended = Promise.all([once(host.child, 'exit'), once(server.child, 'exit')]);
    await stopOrphanedHost(root, (message) => logs.push(message));
    assert.deepEqual(await ended, [
      [null, 'SIGKILL'],
      [null, 'SIGKILL'],
    ]);
    assert.deepEqual(logs, [`stopping host ${host.pid}, which outlived its supervisor`]);
  },
);

test(
  'a process that only the failed stop of the last supervisor recorded is stopped',
  { timeout: 5_000 },
  async (t) => {
    const { root, host, server } = await orphanedHome(t);
    rmSync(join(root, 'sessions', 'one.journal'));
    const ended = once(server.child, 'exit');
    const { pid, identity } = server;
    const observedProcesses = [{ pid, parent: 1, group: pid, identity }];
    write(join(root, 'cleanup.json'), { hostPid: host.pid, state: 'unknown', observedProcesses });
    await stopOrphanedHost(root, () => {});
    assert.deepEqual(await ended, [null, 'SIGKILL']);
  },
);

test('a reused PID, and the host of a running supervisor, are left alone', async (t) => {
  const { root, host, server, journal } = await orphanedHome(t);
  const recorded = { pid: process.pid, identity: processStartIdentity(process.pid) };
  write(join(root, 'lock', 'owner.json'), recorded);
  await stopOrphanedHost(root, assert.fail);
  assert.ok(!stopped(host.child) && !stopped(server.child));

  write(join(root, 'lock', 'owner.json'), { ...recorded, identity: 'Thu Jan  1 00:00:00 1970' });
  write(join(root, 'worker.json'), { pid: host.pid, identity: 'Thu Jan  1 00:00:00 1970' });
  journal('Thu Jan  1 00:00:00 1970');
  await stopOrphanedHost(root, assert.fail);
  assert.ok(!stopped(host.child) && !stopped(server.child));
});
