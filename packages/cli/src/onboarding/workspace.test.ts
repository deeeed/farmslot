import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

import {
  initWorkspaceState,
  onboardingWorkspace,
  resolveWorkspace,
  withWorkspaceLock,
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
  assert.equal(
    withWorkspaceLock(lockWs, () => readFileSync(lock, 'utf-8')),
    `${process.pid}\n`,
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);
  assert.throws(() =>
    withWorkspaceLock(lockWs, () => {
      throw new Error('boom');
    }),
  );
  assert.throws(() => readFileSync(lock), /ENOENT/);
});
