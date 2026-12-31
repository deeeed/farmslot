import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { nextCensusInterval } from './process-census.js';
import { NativeProcessTree } from './process-tree.js';
import { alive, processStartIdentity } from './storage.js';

test('a failed persistence observer reports failure without starving another owner', async (t) => {
  const failedTree = new NativeProcessTree(process.pid);
  const healthyTree = new NativeProcessTree(process.pid);
  const errors: Error[] = [];
  let observed = false;
  const stopFailed = failedTree.observe(
    (error) => errors.push(error),
    () => {
      throw new Error('Journal write failed');
    },
  );
  const stopHealthy = healthyTree.observe(
    (error) => {
      throw error;
    },
    () => {
      observed = true;
    },
  );
  t.after(() => {
    stopFailed();
    stopHealthy();
  });
  const deadline = Date.now() + 5000;
  while (!errors.length || !observed) {
    assert.ok(Date.now() < deadline, 'both census owners must receive their outcome');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.match(errors[0]!.message, /Journal write failed/);
});

test('a stalled census keeps its owners, warns, and cannot start overlapping scans', async (t) => {
  const tree = new NativeProcessTree(process.pid);
  const before = tree.snapshot();
  type ExecFile = typeof childProcess.execFile;
  let complete: ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
  let scans = 0;
  const signals: string[] = [];
  const mock = t.mock.method(childProcess, 'execFile', (...args: Parameters<ExecFile>) => {
    scans++;
    complete = args.at(-1) as typeof complete;
    return {
      kill(signal: string) {
        signals.push(signal);
        return true;
      },
    } as ReturnType<ExecFile>;
  });
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const census = before
    .map((entry) => `${entry.pid} ${entry.parent} ${entry.group} ${entry.identity}`)
    .join('\n');
  const warnings: string[] = [];
  const stderr = t.mock.method(process.stderr, 'write', (line: string) => {
    warnings.push(line);
    return true;
  });
  const errors: Error[] = [];
  let observed = 0;
  const stop = tree.observe(
    (error) => errors.push(error),
    () => observed++,
  );
  let stopNext: (() => void) | undefined;
  try {
    t.mock.timers.tick(1000);
    assert.equal(scans, 1);
    assert.equal(mock.mock.calls[0]?.arguments[2]?.timeout, 30_000);
    t.mock.timers.tick(29_999);
    assert.deepEqual(signals, []);
    t.mock.timers.tick(1);
    assert.deepEqual(signals, ['SIGKILL']);
    // Still not closed after the kill: owners old and new wait for it, and no second scan joins it.
    t.mock.timers.tick(30_000);
    assert.deepEqual(signals, ['SIGKILL', 'SIGKILL']);
    stopNext = tree.observe(
      (error) => errors.push(error),
      () => observed++,
    );
    t.mock.timers.tick(10_000);
    assert.equal(scans, 1, 'Expired scan was replaced before its child closed');
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /degraded: ps exceeded 30000 ms; missed 1 in a row/);
    assert.match(warnings[1]!, /degraded: ps has not exited after SIGKILL; missed 2 in a row/);
    complete!(null, '', '');
    assert.deepEqual(
      tree.snapshot(),
      before,
      'Expired snapshot changed tracked process identities',
    );
    // Two missed deadlines back off: the next scan waits longer than the normal second.
    t.mock.timers.tick(1999);
    assert.equal(scans, 1, 'A missed census was retried at the normal interval');
    t.mock.timers.tick(1);
    assert.equal(scans, 2);
    complete!(null, census, '');
    assert.equal(observed, 2, 'A closed census did not resume observation for every owner');
    assert.match(warnings[2]!, /recovered after 2 missed/);
    t.mock.timers.tick(1000);
    assert.equal(scans, 3, 'A quick answer did not restore the normal interval');
    complete!(null, census, '');
    assert.deepEqual(errors, []);
  } finally {
    stop();
    stopNext?.();
    stderr.mock.restore();
    mock.mock.restore();
    syncBuiltinESMExports();
    t.mock.timers.reset();
  }
});

test('the census interval backs off while ps is slow or missed and resets on a quick answer', () => {
  const quick = { answered: true, elapsedMs: 200 };
  const slow = { answered: true, elapsedMs: 5_000 };
  const killed = { answered: false, elapsedMs: 10 };
  assert.equal(nextCensusInterval(1_000, quick), 1_000);
  assert.equal(nextCensusInterval(1_000, slow), 5_000, 'a slow ps runs at most half the time');
  assert.equal(nextCensusInterval(5_000, slow), 10_000);
  assert.equal(nextCensusInterval(1_000, killed), 2_000);
  assert.equal(nextCensusInterval(20_000, killed), 30_000);
  assert.equal(nextCensusInterval(30_000, { answered: false, elapsedMs: 60_000 }), 30_000);
  assert.equal(nextCensusInterval(30_000, quick), 1_000);
});

test('a slow answer warns and backs off, and a retired scan does not slow the next owner', (t) => {
  const tree = new NativeProcessTree(process.pid);
  const census = tree
    .snapshot()
    .map((entry) => `${entry.pid} ${entry.parent} ${entry.group} ${entry.identity}`)
    .join('\n');
  type ExecFile = typeof childProcess.execFile;
  let complete!: (error: Error | null, stdout: string, stderr: string) => void;
  let scans = 0;
  t.mock.method(childProcess, 'execFile', (...args: Parameters<ExecFile>) => {
    scans++;
    complete = args.at(-1) as typeof complete;
    // Never a bare ChildProcess: killing one without a process signals this whole process group.
    return { kill: (_signal: string) => true } as ReturnType<ExecFile>;
  });
  syncBuiltinESMExports();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const warnings: string[] = [];
  t.mock.method(process.stderr, 'write', (line: string) => {
    warnings.push(line);
    return true;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fail = (error: Error) => {
    throw error;
  };
  let stop = tree.observe(fail);
  t.after(() => {
    stop();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const answer = (elapsedMs: number) => {
    now += elapsedMs;
    complete(null, census, '');
  };
  t.mock.timers.tick(1000);
  answer(5000);
  assert.match(warnings[0]!, /degraded: ps took 5000 ms/);
  t.mock.timers.tick(4999);
  assert.equal(scans, 1);
  t.mock.timers.tick(1);
  answer(200);
  assert.match(warnings[1]!, /recovered: ps answers quickly again/);
  t.mock.timers.tick(1000);
  assert.equal(scans, 3);
  // Its only owner leaves during the scan, whose kill is then nobody's miss.
  stop();
  stop = tree.observe(fail);
  complete(Object.assign(new Error('killed'), { code: null, signal: 'SIGKILL' }), '', '');
  t.mock.timers.tick(1000);
  assert.equal(scans, 4, 'the next owner waited out the retired scan');
  // Nor is one that nobody waits for, however long it takes to close after its kill.
  stop();
  t.mock.timers.tick(30_000);
  t.mock.timers.tick(30_000);
  complete(null, '', '');
  stop = tree.observe(fail);
  t.mock.timers.tick(1000);
  assert.equal(scans, 5);
  answer(200);
  assert.equal(warnings.length, 2, warnings.at(-1));
});

test('periodic scans are shared and an in-flight failure does not reach replaced subscribers', async (t) => {
  const tree = new NativeProcessTree(process.pid);
  const second = new NativeProcessTree(process.pid);
  let complete: ((error: Error, stdout: string, stderr: string) => void) | undefined;
  let scans = 0;
  type ExecFile = typeof childProcess.execFile;
  const mock = t.mock.method(childProcess, 'execFile', (...args: Parameters<ExecFile>) => {
    scans++;
    complete = args.at(-1) as typeof complete;
    // A controlled in-flight census; construction and cleanup use real OS metadata.
    return {} as ReturnType<ExecFile>;
  });
  syncBuiltinESMExports();
  let retiredErrors = 0;
  let nextErrors = 0;
  let liveErrors = 0;
  const retire = tree.observe(() => {
    retiredErrors++;
  });
  const stopSecond = second.observe(() => {
    liveErrors++;
  });
  let stopNext: (() => void) | undefined;
  try {
    const deadline = Date.now() + 5000;
    while (!complete && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(complete);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(scans, 1, 'Two trees or a slow census started overlapping scans');
    retire();
    stopNext = tree.observe(() => {
      nextErrors++;
    });
    complete(new Error('Census failed'), '', '');
    assert.equal(retiredErrors, 0);
    assert.equal(nextErrors, 0, 'A new registration consumed an older in-flight scan');
    assert.equal(liveErrors, 1, 'Census failure was hidden from its live owner');
  } finally {
    retire();
    stopSecond();
    stopNext?.();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('signals revalidate targeted PID identity and propagate query failure', async (t) => {
  const root = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  await once(root, 'spawn');
  const tree = new NativeProcessTree(root.pid!);
  const original = childProcess.execFile;
  let fail = false;
  const mock = t.mock.method(childProcess, 'execFile', (...args: Parameters<typeof original>) => {
    const complete = args.at(-1) as (error: Error | null, output: string, stderr: string) => void;
    return original('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], { encoding: 'utf8' }, () => {
      complete(
        fail ? new Error('Targeted identity unavailable') : null,
        `${root.pid} 1 ${root.pid} changed-start-time\n`,
        '',
      );
    });
  });
  syncBuiltinESMExports();
  try {
    await tree.terminate();
    assert.equal(alive(root.pid!), true, 'A reused PID identity was signalled');
    fail = true;
    await assert.rejects(() => tree.terminate(), /Targeted identity unavailable/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await tree.stop();
    if (alive(root.pid!)) await once(root, 'exit');
  }
});

test('cleanup retains a detached child after its title changes and parent exits', async () => {
  const childCode = `
    process.send(process.pid);
    process.on('message', () => { process.title = 'native-renamed-tool'; process.send('renamed'); });
    setInterval(() => {}, 1000);
  `;
  const root = spawn(
    process.execPath,
    [
      '-e',
      `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    child.on('message', message => process.send(message));
    process.on('message', () => child.send('rename'));
  `,
    ],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  let descendant: number | undefined;
  try {
    [descendant] = await once(root, 'message');
    assert.ok(typeof descendant === 'number');
    const tree = new NativeProcessTree(root.pid!);
    const renamed = once(root, 'message');
    root.send('rename');
    assert.equal((await renamed)[0], 'renamed');
    const exited = once(root, 'exit');
    root.kill('SIGKILL');
    await exited;
    assert.ok(alive(descendant));
    assert.equal(await tree.empty(), false);
    await tree.stop();
    const deadline = Date.now() + 3_000;
    while (alive(descendant) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(alive(descendant), false, 'Detached renamed child survived cleanup');
    assert.equal(await tree.empty(), true);
  } finally {
    if (root.pid && alive(root.pid)) root.kill('SIGKILL');
    if (descendant && alive(descendant)) process.kill(descendant, 'SIGKILL');
  }
});

test('a detached group remains owned after its only observed launcher exits', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'native-detached-group-'));
  const launcherFile = join(dir, 'launcher.pid');
  const workerFile = join(dir, 'worker.pid');
  const triggerFile = join(dir, 'start');
  const workerCode = `
    const fs = require('node:fs');
    setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(dir)})) process.exit(0);
    }, 20);
  `;
  const launcherCode = `
    const fs = require('node:fs');
    const publishPid = (file, pid) => {
      fs.writeFileSync(file + '.tmp', String(pid));
      fs.renameSync(file + '.tmp', file);
    };
    publishPid(${JSON.stringify(launcherFile)}, process.pid);
    const poll = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(dir)})) process.exit(0);
      if (!fs.existsSync(${JSON.stringify(triggerFile)})) return;
      clearInterval(poll);
      const worker = require('node:child_process').spawn(
        process.execPath, ['-e', ${JSON.stringify(workerCode)}], { stdio: 'ignore' }
      );
      worker.once('spawn', () => {
        publishPid(${JSON.stringify(workerFile)}, worker.pid);
        process.exit(0);
      });
    }, 10);
  `;
  const rootCode = `
    require('node:child_process').spawn(
      process.execPath, ['-e', ${JSON.stringify(launcherCode)}],
      { detached: true, stdio: 'ignore' }
    );
    setInterval(() => {}, 1000);
  `;
  const root = spawn(process.execPath, ['-e', rootCode], {
    detached: true,
    stdio: 'ignore',
  });
  const deadline = Date.now() + 2500;
  const pidAt = (file: string) => {
    if (!existsSync(file)) return undefined;
    const pid = Number(readFileSync(file, 'utf8'));
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
  };
  const waitFor = async (predicate: () => boolean) => {
    while (!predicate()) {
      assert.equal(root.exitCode, null, 'fixture root exited before reporting readiness');
      assert.equal(root.signalCode, null, 'fixture root was stopped before reporting readiness');
      assert.ok(Date.now() < deadline, 'fixture did not reach its process checkpoint');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  t.after(() => {
    try {
      if (root.pid && alive(root.pid)) root.kill('SIGKILL');
      for (const file of [launcherFile, workerFile]) {
        const pid = pidAt(file);
        if (!pid) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await waitFor(() => pidAt(launcherFile) !== undefined);
  const launcher = pidAt(launcherFile)!;
  const tree = new NativeProcessTree(root.pid!);
  assert.ok(tree.snapshot().some(({ pid, group }) => pid === launcher && group === launcher));
  writeFileSync(triggerFile, '');
  await waitFor(() => pidAt(workerFile) !== undefined && !alive(launcher));
  const worker = pidAt(workerFile)!;
  assert.ok(!tree.snapshot().some(({ pid }) => pid === worker));
  const exited = once(root, 'exit', { signal: AbortSignal.timeout(2500) });
  root.kill('SIGKILL');
  await exited;
  assert.equal(alive(worker), true);
  assert.equal(await tree.empty({ includeDetachedGroups: true }), false);
  assert.equal(tree.detachedGroupsAlive(), true);
  // A dev server the worker left behind is the worker's own: stop ends it, so close settles
  // instead of failing on a survivor nothing signals.
  await tree.stop({ includeDetachedGroups: true });
  const stopped = Date.now() + 3_000;
  while (alive(worker) && Date.now() < stopped)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(worker), false, 'stop ends the unobserved member of the detached group');
  assert.equal(tree.detachedGroupsAlive(), false);
  assert.equal(await tree.empty({ includeDetachedGroups: true }), true);
});

test('explicit confirmation remembers group changes and leaderless ownership', async (t) => {
  const root = 100039811;
  const child = root + 1;
  const leaderlessGroup = root + 2;
  const member = root + 3;
  let census =
    `${root} 1 ${root} original root\n` +
    `${child} ${root} ${root} original child\n` +
    `${member} ${root} ${leaderlessGroup} observed member\n`;
  const mock = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      queueMicrotask(() => callback(null, census, ''));
      return new childProcess.ChildProcess();
    },
  );
  syncBuiltinESMExports();
  const verify = { includeDetachedGroups: true };
  try {
    const tree = await NativeProcessTree.create(root);
    census =
      `${root} 1 ${root} original root\n` +
      `${child} ${root} ${child} original child\n` +
      `${member} ${root} ${leaderlessGroup} observed member\n`;
    await tree.capture();

    census =
      `${child + 5} 1 ${child} unobserved worker\n` +
      `${member + 5} 1 ${leaderlessGroup} unobserved member\n`;
    assert.equal(await tree.empty(verify), false, 'a known PID moved to a detached group');
    assert.equal(await tree.empty(), true, 'ordinary cleanup keeps its existing policy');

    census = `${member + 5} 1 ${leaderlessGroup} unobserved member\n`;
    assert.equal(await tree.empty(verify), false, 'the group was observed only through its member');

    census = '';
    assert.equal(await tree.empty(verify), true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

// A worker's detached group can die out and its ID be reused by an unrelated process that
// double-forks into a leaderless group. Stop must never signal that stranger.
test('a detached group that died out is forgotten, so its reused ID is never signaled', async (t) => {
  const root = 100039821;
  const launcher = root + 1;
  const member = launcher + 1;
  const foreign = launcher + 7;
  const tree = new NativeProcessTree(root, {
    snapshot: new Map([
      [root, { pid: root, parent: process.pid, group: root, identity: 'original root' }],
      [launcher, { pid: launcher, parent: root, group: launcher, identity: 'original launcher' }],
    ]),
  });
  let census = `${member} 1 ${launcher} unobserved worker\n`;
  const ps = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      queueMicrotask(() => callback(null, census, ''));
      return new childProcess.ChildProcess();
    },
  );
  const kill = t.mock.method(process, 'kill', (pid: number) => {
    assert.notEqual(pid, foreign, 'a process outside the worker is never signaled');
    return true;
  });
  syncBuiltinESMExports();
  const verify = { includeDetachedGroups: true };
  try {
    assert.equal(await tree.empty(verify), false, 'the worker group still has a member');
    census = '';
    assert.equal(await tree.empty(verify), true, 'the group died out');
    census = `${foreign} 1 ${launcher} foreign daemon in a reused leaderless group\n`;
    assert.equal(await tree.empty(verify), true, 'a reused group ID is not the worker group');
    await tree.stop(verify);
    assert.equal(kill.mock.callCount(), 0);
  } finally {
    ps.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
  }
});

// A stopped detached member must still be killed when the second census fails: left stopped it
// holds its port, and close fails on it.
test('a failed follow-up census still kills the detached members already stopped', async (t) => {
  const root = 100039831;
  const launcher = root + 1;
  const member = launcher + 1;
  const tree = new NativeProcessTree(root, {
    snapshot: new Map([
      [root, { pid: root, parent: process.pid, group: root, identity: 'original root' }],
      [launcher, { pid: launcher, parent: root, group: launcher, identity: 'original launcher' }],
    ]),
  });
  const rows = `${member} 1 ${launcher} dev server\n`;
  let calls = 0;
  const ps = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      calls += 1;
      // The stop's first census reads the member; its follow-up census fails; the targeted
      // reread answers only for the PIDs it names.
      const argv = args[1];
      const pidList = Array.isArray(argv) && argv[0] === '-p' ? String(argv[1]).split(',') : null;
      const answer = pidList
        ? rows
            .split('\n')
            .filter((line) => pidList.includes(line.split(' ')[0]))
            .join('\n')
        : rows;
      queueMicrotask(() =>
        calls === 2 ? callback(new Error('census failed'), '', '') : callback(null, answer, ''),
      );
      return new childProcess.ChildProcess();
    },
  );
  const signals: Array<[number, string | number | undefined]> = [];
  const kill = t.mock.method(process, 'kill', (pid: number, kind?: string | number) => {
    signals.push([pid, kind]);
    return true;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(tree.stop({ includeDetachedGroups: true }), /census failed/);
    assert.deepEqual(signals, [
      [member, 'SIGSTOP'],
      [member, 'SIGKILL'],
    ]);
  } finally {
    ps.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
  }
});

// Shutdown routinely mixes an exited owned PID with the stopped detached server: the targeted
// `ps -p` then exits 1 while printing the server. Stop must still kill it.
test('a targeted reread that names an exited PID still kills the stopped detached member', async (t) => {
  const root = 100039841;
  const launcher = root + 1;
  const member = launcher + 1;
  const tree = new NativeProcessTree(root, {
    snapshot: new Map([
      [root, { pid: root, parent: process.pid, group: root, identity: 'original root' }],
      [launcher, { pid: launcher, parent: root, group: launcher, identity: 'original launcher' }],
    ]),
  });
  const rootRow = `${root} ${process.pid} ${root} original root`;
  const memberRow = `${member} 1 ${launcher} dev server`;
  let calls = 0;
  const ps = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      calls += 1;
      const argv = args[1];
      const targeted = Array.isArray(argv) && argv[0] === '-p';
      queueMicrotask(() => {
        // First census: the root and the server. Follow-up census: fails. Targeted reread of
        // the root and the server: the root has exited, so ps exits 1 and prints the server.
        if (targeted) callback(Object.assign(new Error('ps: exit 1'), { code: 1 }), memberRow, '');
        else if (calls === 2) callback(new Error('census failed'), '', '');
        else callback(null, `${rootRow}\n${memberRow}\n`, '');
      });
      return new childProcess.ChildProcess();
    },
  );
  const signals: Array<[number, string | number | undefined]> = [];
  const kill = t.mock.method(process, 'kill', (pid: number, kind?: string | number) => {
    if (kind === 0 && pid === root)
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    if (kind !== 0) signals.push([pid, kind]);
    return true;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(tree.stop({ includeDetachedGroups: true }), /census failed/);
    assert.deepEqual(
      signals.filter(([pid]) => pid === member),
      [
        [member, 'SIGSTOP'],
        [member, 'SIGKILL'],
      ],
    );
  } finally {
    ps.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
  }
});

test('only a detached group still led by its recorded leader, or by nobody, is still alive', async (t) => {
  // Its input ends with this process, so it never outlives a killed test.
  const other = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  t.after(() => other.kill('SIGKILL'));
  await once(other, 'spawn');
  const group = other.pid!;
  const birth = processStartIdentity(group);
  const root = { pid: 100_038_300, parent: 1, group: 100_038_300, identity: 'root' };
  const member = { pid: 100_038_301, parent: root.pid, group, identity: 'member' };
  /** A tree that saw this group, with a leader born at `leader` or without one. */
  const observed = (leader?: string) =>
    new NativeProcessTree(root.pid, {
      snapshot: new Map(
        [root, member, ...(leader ? [{ pid: group, parent: 1, group, identity: leader }] : [])].map(
          (entry) => [entry.pid, entry],
        ),
      ),
    }).detachedGroupsAlive();
  assert.equal(observed(birth), true);
  assert.equal(observed('an earlier birth'), false, 'another leader reuses the group ID');
  assert.equal(observed(), false, 'a leaderless group cannot regain a leader');
});

test('a distinct leader in the detached group proves numeric group reuse', async (t) => {
  const root = 100039801;
  const launcher = root + 1;
  const member = launcher + 1;
  const tree = new NativeProcessTree(root, {
    snapshot: new Map([
      [root, { pid: root, parent: process.pid, group: root, identity: 'original root' }],
      [launcher, { pid: launcher, parent: root, group: launcher, identity: 'original launcher' }],
    ]),
  });
  let census = `${member} 1 ${launcher} unobserved worker\n`;
  const mock = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      queueMicrotask(() => callback(null, census, ''));
      return new childProcess.ChildProcess();
    },
  );
  syncBuiltinESMExports();
  try {
    assert.equal(await tree.empty({ includeDetachedGroups: true }), false);
    census += `${launcher} 1 ${launcher} unrelated replacement leader\n`;
    assert.equal(await tree.empty({ includeDetachedGroups: true }), true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('retains stopped root observation without retaining live signal ownership', async (t) => {
  const root = 100039802;
  let census = `${process.pid} 1 ${process.pid} inspector\n${root} 100039801 100039801 original host birth\n`;
  const ps = t.mock.method(childProcess, 'execFileSync', () => census);
  const kill = t.mock.method(process, 'kill', () => {
    assert.fail('a departed root must never be signalled');
  });
  syncBuiltinESMExports();
  try {
    const tree = new NativeProcessTree(root);
    const original = tree.snapshot();
    census = `${process.pid} 1 ${process.pid} inspector\n`;
    await tree.capture();
    assert.equal(await tree.empty(), true);
    assert.deepEqual(tree.snapshot(), original);
    await tree.stop();
  } finally {
    ps.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
  }
});

test('shared background observers run at most one full census per second', async (t) => {
  const first = new NativeProcessTree(process.pid);
  const second = new NativeProcessTree(process.pid);
  const snapshot = first
    .snapshot()
    .map((entry) => `${entry.pid} ${entry.parent} ${entry.group} ${entry.identity}`)
    .join('\n');
  let scans = 0;
  const mock = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      scans++;
      const callback = args.at(-1);
      if (typeof callback !== 'function') throw new Error('Census callback missing');
      queueMicrotask(() => callback(null, snapshot, ''));
      return new childProcess.ChildProcess();
    },
  );
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fail = (error: Error) => {
    throw error;
  };
  const stopFirst = first.observe(fail);
  const stopSecond = second.observe(fail);
  try {
    t.mock.timers.tick(999);
    assert.equal(scans, 0, 'Idle census started before its one-second interval');
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(scans, 1, 'Observers must share the same census');
    for (let interval = 0; interval < 9; interval++) {
      t.mock.timers.tick(1000);
      await Promise.resolve();
    }
    assert.equal(scans, 10);
  } finally {
    stopFirst();
    stopSecond();
    mock.mock.restore();
    syncBuiltinESMExports();
    t.mock.timers.reset();
  }
});

test(
  'cleanup waits for an async batched census while the event loop stays available',
  { timeout: 5000 },
  async (t) => {
    let release: (() => void) | undefined;
    const root = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    t.after(async () => {
      release?.();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (root.pid && alive(root.pid)) process.kill(-root.pid, 'SIGKILL');
      if (root.pid && root.exitCode === null && root.signalCode === null) await once(root, 'exit');
    });
    await once(root, 'spawn');
    const tree = new NativeProcessTree(root.pid!);
    const exec = childProcess.execFile;
    const sync = childProcess.execFileSync;
    let syncScans = 0;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    t.mock.method(childProcess, 'execFileSync', (...args: Parameters<typeof sync>) => {
      syncScans++;
      return sync(...args);
    });
    t.mock.method(childProcess, 'execFile', (...args: Parameters<typeof exec>) => {
      const complete = args.at(-1) as (error: Error | null, output: string, stderr: string) => void;
      return exec(
        'ps',
        ['-axo', 'pid=,ppid=,pgid=,lstart='],
        { encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (first) {
            first = false;
            release = () => complete(error, stdout, stderr);
            entered();
          } else complete(error, stdout, stderr);
        },
      );
    });
    syncBuiltinESMExports();

    const stopped = tree.stop();
    assert.ok(stopped instanceof Promise);
    await ready;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(syncScans, 0, 'Cleanup ran a synchronous ps while waiting');
    assert.equal(alive(root.pid!), true, 'Unverified process was signalled');
    release!();
    await stopped;
    if (root.exitCode === null && root.signalCode === null) await once(root, 'exit');
    assert.equal(await tree.empty(), true);
  },
);

test('cleanup censuses cap concurrency and expired queued reads never spawn later', async (t) => {
  const tree = new NativeProcessTree(process.pid);
  type Complete = (error: Error | null, output: string, stderr: string) => void;
  const callbacks: Complete[] = [];
  const mock = t.mock.method(
    childProcess,
    'execFile',
    (...args: Parameters<typeof childProcess.execFile>) => {
      callbacks.push(args.at(-1) as Complete);
      return new childProcess.ChildProcess();
    },
  );
  syncBuiltinESMExports();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads = Promise.allSettled(Array.from({ length: 5 }, () => tree.capture()));
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(callbacks.length, 4);
    t.mock.timers.tick(5000);
    for (const complete of callbacks) complete(null, '', '');
    const settled = await reads;
    assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 4);
    const expired = settled.find((result) => result.status === 'rejected');
    assert.equal(expired?.status, 'rejected');
    if (expired?.status === 'rejected') assert.match(String(expired.reason), /deadline/);
    assert.equal(mock.mock.calls.length, 4, 'Expired census started after a slot became free');
  } finally {
    t.mock.timers.tick(5000);
    for (const complete of callbacks) complete(null, '', '');
    await reads;
    t.mock.timers.reset();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a gated tree reads only its root; the next census adds its descendants', async () => {
  const root = spawn(
    process.execPath,
    [
      '-e',
      `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.send(child.pid);
      setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  let tree: NativeProcessTree | undefined;
  try {
    const [descendant] = (await once(root, 'message')) as [number];
    tree = new NativeProcessTree(root.pid!, { gated: true });
    assert.deepEqual(
      tree.snapshot().map((entry) => entry.pid),
      [root.pid],
      'only the root is read at the gate',
    );
    await tree.capture();
    assert.ok(tree.snapshot().some((entry) => entry.pid === descendant));
  } finally {
    await tree?.stop();
    if (root.pid && alive(root.pid)) root.kill('SIGKILL');
  }
});
