import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import './paths-migrate.test-home.js';

import { migratePaths } from './paths-migrate.js';
import { assertMigrated, fixture, put, startService } from './paths-migrate.test-support.js';
import { info } from './paths-migrate-io.js';

test('marker files inside expected directory trees are skipped, moved and restored', async (t) => {
  const f = await fixture(t);
  const markers = [
    'review-workspaces/.metadata_never_index',
    'review-workspaces/owner/operations/.DS_Store',
    'native-sessions/nodes/.DS_Store',
    'task-pins/.DS_Store',
  ].map((name) => path.join(f.home, name));
  markers.push(
    path.join(f.runs, 'review-workspace-tasks/.DS_Store'),
    path.join(f.runs, 'archive/.DS_Store'),
    path.join(f.current, '.DS_Store'),
    path.join(f.checkout, 'projects/.DS_Store'),
  );
  for (const file of markers) await put(file, 'marker');
  assert.deepEqual((await migratePaths(f.options, 'plan')).conflicts, []);
  await assertMigrated(f, await migratePaths(f.options, 'apply'));
  assert.ok(await info(path.join(f.home, 'state/review-workspaces/.metadata_never_index')));
  await migratePaths(f.options, 'rollback');
  for (const file of markers) assert.ok(await info(file), file);
});

test('dependency lockfiles, archived blocked runs and reused process ids do not block', async (t) => {
  const f = await fixture(t);
  const checkout = path.join(f.home, 'review-workspaces/review/repo');
  for (const name of ['yarn.lock', 'ios/Podfile.lock', 'Gemfile.lock', 'Cargo.lock', 'app.pid'])
    await put(path.join(checkout, name), '# dependency versions\nPODS: 1\n');
  await put(path.join(f.runs, 'archive/run-old.json'), { id: 'run-old', status: 'blocked' });
  // This live test process is neither a gateway nor a node, like any reused id.
  await put(path.join(f.runs, 'gateway-7801.pid'), `${process.ppid}\n`);
  await put(path.join(f.home, 'node.pid'), `${process.ppid}\n`);
  await put(path.join(f.home, 'gateways.live/1-old.json'), {
    pid: process.ppid,
    farmslotRoot: f.checkout,
    port: 7801,
  });
  const foreign = await startService(t, f, { entry: 'simulator/launchd_sim.js' });
  await put(path.join(f.runs, 'gateway-7777.pid'), `${foreign}\n`);
  const service = await startService(t, f);
  await put(path.join(f.runs, 'gateway-7778.pid'), `${service}\n`);
  assert.equal((await migratePaths(f.options, 'apply')).status, 'complete');
});

test('an unreadable Farmslot lock still refuses', async (t) => {
  const f = await fixture(t);
  await put(path.join(f.runs, 'gateway-7801.pid'), 'not a process id');
  await assert.rejects(migratePaths(f.options, 'apply'), /Cannot establish offline state/);
});

for (const script of ['host', 'supervisor'])
  test(`a live native chat ${script} of this home refuses; another home's does not`, async (t) => {
    const f = await fixture(t);
    const entry = `install/node_modules/@farmslot/agent-runtime/dist/native/${script}.js`;
    await startService(t, f, {
      entry,
      args: [path.join(f.root, 'home-other/native-sessions/nodes/a')],
    });
    assert.equal((await migratePaths(f.options, 'apply')).status, 'complete');
    await migratePaths(f.options, 'rollback');
    await startService(t, f, { entry, args: [path.join(f.home, 'native-sessions/nodes/a')] });
    await assert.rejects(
      migratePaths(f.options, 'apply'),
      new RegExp(`Native chat ${script} is running`),
    );
  });

test('a node installed anywhere refuses when its environment selects either home', async (t) => {
  const f = await fixture(t);
  const targetHome = path.join(f.root, 'renamed');
  const name = '@farmslot/node-standalone';
  const options = { ...f.options, targetHome };
  await startService(t, f, {
    entry: 'node-other/dist/index.js',
    name,
    env: { FARMSLOT_HOME: path.join(f.root, 'home-other') },
  });
  // Tools a worker starts inherit the home, but are not Farmslot services.
  await startService(t, f, { entry: 'mcp/dist/index.js', env: { FARMSLOT_HOME: f.home } });
  assert.equal((await migratePaths(options, 'apply')).status, 'complete');
  await migratePaths(options, 'rollback');
  await startService(t, f, {
    entry: 'node-target/dist/index.js',
    name,
    env: { FARMSLOT_HOME: targetHome },
  });
  await assert.rejects(migratePaths(options, 'apply'), /node is running .*node-target/);
  assert.ok(await info(path.join(f.home, 'task-pins')));
});

test('a relative home belongs to the directory its node runs in', async (t) => {
  const f = await fixture(t);
  await startService(t, f, {
    entry: 'relative-node/dist/index.js',
    name: '@farmslot/node',
    cwd: f.root,
    env: { FARMSLOT_HOME: './home' },
  });
  await assert.rejects(migratePaths(f.options, 'apply'), /relative-node/);
});

test('a node without a selected home is using the default one', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.root, path.basename(resolveFarmPaths({ role: 'node', env: {} }).home));
  await mkdir(home);
  await startService(t, f, { entry: 'default-node/dist/index.js', name: '@farmslot/node' });
  await assert.rejects(migratePaths({ ...f.options, home }, 'apply'), /default-node/);
});

test('the installed CLI is refused as farm root until a checkout is selected', async (t) => {
  const f = await fixture(t);
  // The code under test lives in this repository, so install it by linking its parent.
  const share = path.join(f.root, '.local/share');
  await mkdir(share, { recursive: true });
  await symlink(path.resolve('../..', '..'), path.join(share, 'farmslot-cli'));
  const { checkoutRoot, ...options } = f.options;
  const plan = await migratePaths(options, 'plan');
  assert.match(plan.conflicts.join('\n'), /Farm root is the installed CLI.*--root/);
  await assert.rejects(migratePaths(options, 'apply'), /Farm root is the installed CLI/);
  assert.equal(await info(path.join(f.home, 'backups')), undefined);
  for (const selected of [
    { ...options, checkoutRoot },
    { ...options, env: { ...options.env, FARMSLOT_ROOT: checkoutRoot } },
  ]) {
    const allowed = await migratePaths(selected, 'plan');
    assert.equal(allowed.farmRoot, f.checkout);
    assert.doesNotMatch(allowed.conflicts.join('\n'), /Farm root/);
  }
});
