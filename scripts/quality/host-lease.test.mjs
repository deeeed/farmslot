import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DIR_ENV, LEASE_ENV, processStart, SLOTS_ENV } from './lib/host-lease.mjs';

const LIB = path.resolve(import.meta.dirname, 'lib/host-lease.mjs');
const TYPECHECK = path.resolve(import.meta.dirname, 'run-typecheck.mjs');
const TSX_TESTS = path.resolve(import.meta.dirname, 'run-tsx-tests.mjs');

/** A check that queues when it should not would wait for as long as this process runs. */
const LIMIT = { timeout: 30_000 };

// Detached groups do not receive the terminal's Ctrl-C. A signal can skip t.after.
const live = new Set();
function stopGroup(child) {
  if (!live.has(child)) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    // The process may have exited just before Node delivers its exit event.
    if (error.code !== 'ESRCH') throw error;
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    for (const child of live) stopGroup(child);
    process.kill(process.pid, signal);
  });
}

/** A private lease directory and an environment without the caller's lease or CI marker. */
function sandbox(t, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'host-lease-'));
  const children = [];
  t.after(async () => {
    for (const child of children) stopGroup(child);
    await Promise.all(children.map((child) => child.closed));
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { ...process.env, [DIR_ENV]: dir, ...extra };
  for (const key of [LEASE_ENV, 'CI', 'GITHUB_ACTIONS', SLOTS_ENV])
    if (!(key in extra)) delete env[key];
  return { dir, env, children };
}

const ACQUIRE = `import { acquireHostLease } from ${JSON.stringify(LIB)};\n`;

function start(box, args, env = box.env) {
  const child = spawn(process.execPath, args, {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  box.children.push(child);
  live.add(child);
  child.once('exit', () => live.delete(child));
  child.closed = once(child, 'close');
  child.output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk) => {
      child.output += chunk;
      child.emit('output');
    });
  return child;
}

function run(box, body, env) {
  return start(box, ['--input-type=module', '-e', ACQUIRE + body], env);
}

/** Wait for `pattern` in the output; fails when the child ends or 20 s pass without it. */
async function until(child, pattern) {
  const closed = child.closed.then(() => 'closed');
  const signal = AbortSignal.timeout(20_000);
  while (!pattern.test(child.output)) {
    const event = await Promise.race([once(child, 'output', { signal }), closed]);
    if (event === 'closed') assert.match(child.output, pattern);
  }
}

/** A process that holds a lease until it is killed. */
async function hold(box) {
  const child = run(box, 'console.log(acquireHostLease()); setInterval(() => {}, 1000);');
  await until(child, /held/);
  return child;
}

test('a nested check inherits the lease instead of waiting for its own parent', LIMIT, (t) => {
  const box = sandbox(t, { [SLOTS_ENV]: '1' });
  const nested = `${ACQUIRE}console.log('inner', acquireHostLease());`;
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `${ACQUIRE}import { spawnSync } from 'node:child_process';
       console.log('outer', acquireHostLease());
       spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(nested)}], { stdio: 'inherit' });`,
    ],
    { env: box.env, encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(result.stdout, 'outer held\ninner inherited\n', result.stderr);
});

test(
  'an inherited lease counts only with a running holder and its start time',
  LIMIT,
  async (t) => {
    const gone = spawnSync(process.execPath, ['-e', '']);
    for (const lease of [`${gone.pid}:${Date.now()}`, `${process.pid}:bogus`, `${process.pid}:1`]) {
      const box = sandbox(t);
      const child = run(box, 'console.log(acquireHostLease());', {
        ...box.env,
        [LEASE_ENV]: lease,
      });
      await child.closed;
      assert.equal(child.output, 'held\n', lease);
    }
  },
);

test('a check runs without the limit where ps cannot report start times', LIMIT, async (t) => {
  const box = sandbox(t);
  const child = run(box, 'console.log(acquireHostLease());', { ...box.env, PATH: box.dir });
  await child.closed;
  assert.match(child.output, /no shared limit: ps/);
  assert.match(child.output, /^unavailable$/m);
  assert.deepEqual(readdirSync(box.dir), []);
});

test('a waiter names the holder and takes the slot when the holder is killed', LIMIT, async (t) => {
  const box = sandbox(t, { [SLOTS_ENV]: '1' });
  const holder = await hold(box);
  const waiter = run(box, 'console.log(acquireHostLease());');
  await until(waiter, /queued, not hung/);
  assert.match(waiter.output, new RegExp(`pid ${holder.pid} \\(.+\\) in `));
  assert.doesNotMatch(waiter.output, /^held$/m);
  holder.kill('SIGKILL');
  await waiter.closed;
  assert.match(waiter.output, /^held$/m);
});

test('a reused PID does not keep a dead holder’s slot', LIMIT, async (t) => {
  const box = sandbox(t, { [SLOTS_ENV]: '1' });
  const lease = { pid: process.pid, command: 'x', cwd: '/', since: 0 };
  const slot = path.join(box.dir, 'slot-0.1');
  writeFileSync(slot, JSON.stringify({ ...lease, start: processStart(process.pid) - 60_000 }));
  const child = run(box, 'console.log(acquireHostLease());');
  await child.closed;
  assert.equal(child.output, 'held\n');

  // The same PID with its real start time does hold the slot.
  rmSync(box.dir, { recursive: true });
  const live = sandbox(t, { [SLOTS_ENV]: '1' });
  writeFileSync(
    path.join(live.dir, 'slot-0.1'),
    JSON.stringify({ ...lease, start: processStart(process.pid) }),
  );
  const waiter = run(live, 'acquireHostLease();');
  await until(waiter, /queued, not hung/);
});

test('CI and a zero limit skip the lease without touching the directory', LIMIT, async (t) => {
  for (const [extra, expected] of [
    [{ CI: 'true' }, 'ci'],
    [{ GITHUB_ACTIONS: 'true' }, 'ci'],
    [{ [SLOTS_ENV]: '0' }, 'off'],
  ]) {
    const box = sandbox(t, extra);
    const child = run(box, 'console.log(acquireHostLease());');
    await child.closed;
    assert.equal(child.output, `${expected}\n`);
    assert.deepEqual(readdirSync(box.dir), []);
  }
});

test(
  'contending processes never exceed the slot count, and every one gets a turn',
  LIMIT,
  async (t) => {
    const box = sandbox(t, { [SLOTS_ENV]: '2' });
    const log = path.join(box.dir, 'log');
    // Half of the holders die by SIGKILL, so slots are reclaimed under contention.
    const children = Array.from({ length: 6 }, (_, index) =>
      run(
        box,
        `import { appendFileSync } from 'node:fs';
       acquireHostLease();
       appendFileSync(${JSON.stringify(log)}, '+');
       setTimeout(() => {
         appendFileSync(${JSON.stringify(log)}, '-');
         ${index % 2 ? "process.kill(process.pid, 'SIGKILL');" : ''}
       }, 150);`,
      ),
    );
    await Promise.all(children.map((child) => child.closed));
    let running = 0;
    let peak = 0;
    for (const mark of readFileSync(log, 'utf8')) {
      running += mark === '+' ? 1 : -1;
      peak = Math.max(peak, running);
    }
    assert.equal(readFileSync(log, 'utf8').length, 12);
    assert.equal(peak, 2);
    assert.ok(!readdirSync(box.dir).some((name) => name.startsWith('staged-')));
  },
);

/** Two trivial test files in the sandbox. */
function testFiles(box) {
  const files = path.join(box.dir, 'tests');
  mkdirSync(files);
  for (const name of ['a', 'b'])
    writeFileSync(path.join(files, `${name}.test.ts`), "import 'node:test';\n");
  return files;
}

test('every heavy entrypoint queues', LIMIT, async (t) => {
  const box = sandbox(t, { [SLOTS_ENV]: '1' });
  await hold(box);
  const queued = [
    start(box, [TYPECHECK]),
    start(box, [TSX_TESTS, testFiles(box)]),
    start(box, [path.resolve(import.meta.dirname, 'run-quality.mjs')]),
    start(box, [path.resolve(import.meta.dirname, 'ci-local.mjs')]),
  ];
  await Promise.all(queued.map((child) => until(child, /queued, not hung/)));
});

test('listing workspaces and running one test file do not queue', LIMIT, async (t) => {
  const box = sandbox(t, { [SLOTS_ENV]: '1' });
  await hold(box);
  const light = [
    start(box, [TYPECHECK, '--list']),
    start(box, [TSX_TESTS, path.join(testFiles(box), 'a.test.ts')]),
  ];
  await Promise.all(light.map((child) => child.closed));
  assert.match(light[0].output, /@farmslot\/gateway/);
  assert.match(light[1].output, /a\.test\.ts/);
  for (const child of light) assert.doesNotMatch(child.output, /queued/);
});
