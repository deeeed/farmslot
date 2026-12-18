import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  initWorkspaceState,
  onboardingWorkspace,
  resolveWorkspace,
  withWorkspaceLock,
  withWorkspaceLockAsync,
  type Workspace,
  workspaceAt,
  WorkspaceLockedError,
  workspacePoolDir,
  workspacePoolFile,
  type WorkspaceState,
} from './workspace.js';

const ws = workspaceAt('/tmp/portable-workspace');
const state: WorkspaceState = {
  schema_version: 1,
  source: { mode: 'local', path: '.' },
  machine: 'worker',
  pool_file: 'pool/worker.json',
  packs: {},
  pool_migrations: { applied: [] },
};

test('configured pool validation and registration share a directory and file', () => {
  const original = process.env.FARMSLOT_POOL_DIR;
  try {
    process.env.FARMSLOT_POOL_DIR = './configured-pool';
    assert.equal(workspacePoolDir(ws, state), resolve('./configured-pool'));
    assert.equal(dirname(workspacePoolFile(ws, state)), workspacePoolDir(ws, state));
    assert.equal(workspacePoolFile(ws, state), join(resolve('./configured-pool'), 'worker.json'));
    process.env.FARMSLOT_POOL_DIR = '';
    assert.equal(workspacePoolFile(ws, state), join(ws.farmslotDir, state.pool_file));
  } finally {
    if (original === undefined) delete process.env.FARMSLOT_POOL_DIR;
    else process.env.FARMSLOT_POOL_DIR = original;
  }
});

test('an initialized FARMSLOT_HOME is a workspace without install.sh', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-home-ws-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    FARMSLOT_HOME: join(root, 'home'),
    FARMSLOT_POOL_DIR: join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: join(root, 'projects'),
  } as NodeJS.ProcessEnv;
  assert.equal(onboardingWorkspace(env), null);
  mkdirSync(join(root, 'home'));
  const home = onboardingWorkspace(env);
  assert.ok(home?.homeBacked);
  assert.equal(home.projectsDir, join(root, 'projects'));
  assert.equal(resolveWorkspace(env), null);

  const { state, poolCreated } = initWorkspaceState(
    home,
    { source: { mode: 'local', path: '.' } },
    env,
  );
  assert.equal(poolCreated, true);
  assert.equal(dirname(state.pool_file), join(root, 'pool'));
  assert.equal(JSON.parse(readFileSync(state.pool_file, 'utf-8')).machine, state.machine);
  assert.equal(workspacePoolFile(home, state), state.pool_file);
  assert.equal(resolveWorkspace(env)?.statePath, join(root, 'home', 'state.json'));
});

test('a FARMSLOT_HOME workspace keeps the host pool file its gateway already reads', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-home-pool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    FARMSLOT_HOME: join(root, 'home'),
    FARMSLOT_POOL_DIR: join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: join(root, 'projects'),
  } as NodeJS.ProcessEnv;
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'pool'));
  const host = hostname().split('.')[0].toLowerCase();
  const live = JSON.stringify({ machine: host, host: 'localhost', ssh_user: 'me', slots: [] });
  writeFileSync(join(root, 'pool', `${host}.json`), live);
  const home = onboardingWorkspace(env);
  assert.ok(home);
  const { state, poolCreated } = initWorkspaceState(
    home,
    { source: { mode: 'local', path: '.' } },
    env,
  );
  assert.equal(poolCreated, false);
  assert.equal(state.pool_file, join(root, 'pool', `${host}.json`));
  assert.equal(state.machine, host);
  assert.equal(readFileSync(state.pool_file, 'utf-8'), live);
});

test('the onboarding lock refuses a live holder, reclaims a dead one and is released', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-ws-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockWs = workspaceAt(root);
  const lock = join(root, '.onboarding.lock');
  writeFileSync(lock, `${process.pid}\n`);
  assert.throws(() => withWorkspaceLock(lockWs, () => 'ran'), WorkspaceLockedError);
  assert.equal(readFileSync(lock, 'utf-8'), `${process.pid}\n`);

  // A pid far above any live process: the holder is gone.
  writeFileSync(lock, '99999999\n');
  assert.match(
    withWorkspaceLock(lockWs, () => readFileSync(lock, 'utf-8')),
    new RegExp(`^${process.pid} [0-9a-f-]{36}\\n$`),
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);
  assert.throws(() =>
    withWorkspaceLock(lockWs, () => {
      throw new Error('boom');
    }),
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);

  // While another live reaper holds the guard, a dead lock is left alone: only one reaper decides.
  writeFileSync(lock, '99999999\n');
  writeFileSync(`${lock}.reap`, `${process.pid} live-reaper\n`);
  assert.throws(
    () => withWorkspaceLock(lockWs, () => 'ran', { guardWaitMs: 50 }),
    /reclaiming the lock/,
  );
  assert.equal(readFileSync(lock, 'utf-8'), '99999999\n');
  rmSync(`${lock}.reap`);
  rmSync(lock);

  // If a holder died mid-release leaving both a dead lock and a dead reap guard, recovery succeeds
  // automatically without waiting for manual cleanup.
  writeFileSync(lock, '99999999 dead-lock-token\n');
  writeFileSync(`${lock}.reap`, '99999999 dead-reap-token\n');
  assert.match(
    withWorkspaceLock(lockWs, () => readFileSync(lock, 'utf-8'), { guardWaitMs: 50 }),
    new RegExp(`^${process.pid} [0-9a-f-]{36}\\n$`),
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);
  assert.throws(() => readFileSync(`${lock}.reap`), /ENOENT/);

  // Release removes only the file this run created, never one that replaced it.
  withWorkspaceLock(lockWs, () => writeFileSync(lock, 'someone else\n'));
  assert.equal(readFileSync(lock, 'utf-8'), 'someone else\n');
  rmSync(lock);

  // Workspaces in separate homes that write one pool dir exclude each other there.
  const other = workspaceAt(join(root, 'other-home'), lockWs.farmslotDir);
  withWorkspaceLock(lockWs, () =>
    assert.throws(() => withWorkspaceLock(other, () => 'ran'), WorkspaceLockedError),
  );
  assert.throws(() => readFileSync(join(other.root, '.onboarding.lock')), /ENOENT/);
  assert.throws(() => readFileSync(join(lockWs.farmslotDir, 'pool', '.onboarding.lock')), /ENOENT/);

  // Release takes the reaper's guard too: while a live reaper holds it, the owner's file stays put.
  assert.throws(
    () =>
      withWorkspaceLock(lockWs, () => writeFileSync(`${lock}.reap`, `${process.pid} live\n`), {
        guardWaitMs: 50,
      }),
    /reclaiming the lock/,
  );
  assert.match(readFileSync(lock, 'utf-8'), new RegExp(`^${process.pid} `));
  rmSync(`${lock}.reap`);
  rmSync(lock);

  // If releasing the pool lock fails, the root lock is still released in finally.
  const poolLock = join(lockWs.farmslotDir, 'pool', '.onboarding.lock');
  assert.throws(
    () =>
      withWorkspaceLock(lockWs, () => writeFileSync(`${poolLock}.reap`, `${process.pid} live\n`), {
        guardWaitMs: 50,
      }),
    /reclaiming the lock/,
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);
  assert.match(readFileSync(poolLock, 'utf-8'), new RegExp(`^${process.pid} `));
  rmSync(`${poolLock}.reap`);
  rmSync(poolLock);
});

test('a linked pool file is locked where it is written, including before state.json exists', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-ws-lock-link-'));
  const saved = process.env.FARMSLOT_POOL_DIR;
  delete process.env.FARMSLOT_POOL_DIR;
  t.after(() => {
    if (saved !== undefined) process.env.FARMSLOT_POOL_DIR = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const shared = join(root, 'shared-pool');
  mkdirSync(shared);
  writeFileSync(join(shared, 'm.json'), '{}');
  const linkedDir = join(root, 'linked-pool');
  mkdirSync(linkedDir);
  symlinkSync(join(shared, 'm.json'), join(linkedDir, 'm.json'));
  const home = (name: string, poolFile: string): Workspace => {
    const ws = { ...workspaceAt(join(root, name), join(root, name, 'checkout')), homeBacked: true };
    mkdirSync(ws.root, { recursive: true });
    writeFileSync(
      ws.statePath,
      JSON.stringify({
        schema_version: 1,
        source: { mode: 'local', path: root },
        machine: 'm',
        pool_file: poolFile,
        packs: {},
        pool_migrations: { applied: [] },
      }),
    );
    return ws;
  };
  const viaLink = home('home-a', join(linkedDir, 'm.json'));
  const direct = home('home-b', join(shared, 'm.json'));
  withWorkspaceLock(viaLink, () =>
    assert.throws(() => withWorkspaceLock(direct, () => 'ran'), WorkspaceLockedError),
  );

  // First project add in an initialized FARMSLOT_HOME before state.json exists:
  // bootstrap pool selection picks <poolDir>/<host>.json and must lock its symlink target dir.
  const host = hostname().split('.')[0].toLowerCase();
  writeFileSync(join(shared, `${host}.json`), '{}');
  symlinkSync(join(shared, `${host}.json`), join(linkedDir, `${host}.json`));
  const bootstrapEnv = {
    FARMSLOT_HOME: join(root, 'home-bootstrap'),
    FARMSLOT_POOL_DIR: linkedDir,
    FARMSLOT_PROJECTS_DIR: join(root, 'projects-bootstrap'),
  } as NodeJS.ProcessEnv;
  mkdirSync(bootstrapEnv.FARMSLOT_HOME!);
  const bootstrapHome = onboardingWorkspace(bootstrapEnv);
  assert.ok(bootstrapHome?.homeBacked);
  withWorkspaceLock(
    bootstrapHome,
    () => assert.throws(() => withWorkspaceLock(direct, () => 'ran'), WorkspaceLockedError),
    { env: bootstrapEnv },
  );
  withWorkspaceLock(direct, () =>
    assert.throws(
      () => withWorkspaceLock(bootstrapHome, () => 'ran', { env: bootstrapEnv }),
      WorkspaceLockedError,
    ),
  );
});

/** Advance the mocked clock, then let the lock loop's continuation run. */
async function advance(t: TestContext, ms: number): Promise<void> {
  t.mock.timers.tick(ms);
  await new Promise((settle) => setImmediate(settle));
}

test('the async onboarding lock waits for a live holder, then runs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = mkdtempSync(join(tmpdir(), 'fs-ws-lock-wait-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockWs = workspaceAt(root);
  const env = {};
  let releaseFirst = (): void => {};
  const first = withWorkspaceLockAsync(
    lockWs,
    () => new Promise<string>((done) => (releaseFirst = () => done('first'))),
    { env },
  );
  // Default: no wait, so a held lock refuses at once.
  await assert.rejects(
    withWorkspaceLockAsync(lockWs, async () => 'ran', { env }),
    WorkspaceLockedError,
  );

  const waits: string[] = [];
  let secondRan = false;
  const second = withWorkspaceLockAsync(
    lockWs,
    async () => {
      secondRan = true;
      return 'second';
    },
    { env, lockWaitMs: 5_000, onWait: (msg) => waits.push(msg) },
  );
  // The first attempt met the holder and said so.
  assert.equal(waits.length, 1);
  assert.match(waits[0], new RegExp(`waiting for the lock: .*pid ${process.pid}`));
  // Four backoff polls (50, 100, 200, 400 ms) meet the same holder: still waiting, said once.
  for (const ms of [50, 100, 200, 400]) await advance(t, ms);
  assert.equal(secondRan, false);
  assert.equal(waits.length, 1);

  releaseFirst();
  assert.equal(await first, 'first');
  await advance(t, 800);
  assert.equal(await second, 'second');
  assert.equal(waits.length, 1);
  assert.throws(() => readFileSync(join(root, '.onboarding.lock')), /ENOENT/);
});

test('the async onboarding lock gives up once lockWaitMs has passed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = mkdtempSync(join(tmpdir(), 'fs-ws-lock-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock = join(root, '.onboarding.lock');
  writeFileSync(lock, `${process.pid}\n`);
  const waits: string[] = [];
  const outcome: unknown[] = [];
  void withWorkspaceLockAsync(workspaceAt(root), async () => 'ran', {
    env: {},
    lockWaitMs: 200,
    onWait: (msg) => waits.push(msg),
  }).then(
    (value) => outcome.push(value),
    (error: unknown) => outcome.push(error),
  );
  // Polls at 50 and 150 ms; the last sleep is cut to the 200 ms deadline.
  await advance(t, 50);
  await advance(t, 100);
  await advance(t, 49);
  assert.equal(outcome.length, 0);
  await advance(t, 1);
  assert.ok(outcome[0] instanceof WorkspaceLockedError, String(outcome[0]));
  assert.equal(waits.length, 1);
  assert.equal(readFileSync(lock, 'utf-8'), `${process.pid}\n`);
});

test('the async onboarding lock reclaims a holder that dies while it waits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const root = mkdtempSync(join(tmpdir(), 'fs-ws-lock-dead-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise((done) => holder.once('exit', done));
  t.after(() => holder.kill('SIGKILL'));
  writeFileSync(join(root, '.onboarding.lock'), `${holder.pid} holder\n`);
  const waits: string[] = [];
  const waiting = withWorkspaceLockAsync(workspaceAt(root), async () => 'ran', {
    env: {},
    lockWaitMs: 5_000,
    onWait: (msg) => waits.push(msg),
  });
  // Waiting on the live holder: the first attempt reported it.
  assert.equal(waits.length, 1);
  assert.match(waits[0], new RegExp(`pid ${holder.pid}`));
  holder.kill('SIGKILL');
  await exited;
  // The next poll finds the holder gone, reclaims its lock and runs.
  await advance(t, 50);
  assert.equal(await waiting, 'ran');
  assert.equal(waits.length, 1);
});
