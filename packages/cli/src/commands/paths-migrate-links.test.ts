import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, readlink, rename, rm, symlink, truncate } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  fixture,
  put,
  secondVolume,
} from './paths-migrate.test-support.js';
import { info, inventory } from './paths-migrate-io.js';
import type { MigrationPlan, MoveStep } from './paths-migrate-plan.js';

function moveOf(plan: MigrationPlan, source: string): MoveStep {
  const step = plan.steps.find((entry) => entry.kind === 'move' && entry.source === source);
  assert.ok(step?.kind === 'move', source);
  return step;
}
const warnings = (plan: MigrationPlan) =>
  plan.stays.filter((entry) => entry.reason.startsWith('Warning:'));

test('a same-volume tree is renamed and rolled back without reading its files', async (t) => {
  const f = await fixture(t);
  const profiles = path.join(f.home, 'runner-profiles');
  const huge = path.join(profiles, 'huge.bin');
  await put(huge, '');
  // A sparse terabyte: any pass that reads file contents cannot finish within the test limit.
  await truncate(huge, 2 ** 40);
  for (let directory = 0; directory < 10; directory++) {
    const parent = path.join(profiles, `tree/${directory}`);
    await mkdir(parent, { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, i) => put(path.join(parent, `${i}`), 'x')));
  }
  await symlink('tree/0/0', path.join(profiles, 'link'));
  const mode = (await info(profiles))!.mode & 0o777;
  const linkMode = (await info(path.join(profiles, 'link')))!.mode & 0o777;
  const started = performance.now();
  const plan = await migratePaths(f.options, 'plan');
  assert.ok(performance.now() - started < 2000);
  assert.deepEqual(plan.conflicts, []);
  const target = path.join(f.home, 'config/runner-profiles');
  assert.deepEqual(moveOf(plan, profiles), {
    kind: 'move',
    source: profiles,
    target,
    method: 'rename',
    bytes: 0,
    linksOnly: true,
    relinks: {},
    expected: {
      '': { kind: 'directory', mode, bytes: 0, digest: '' },
      link: { kind: 'link', mode: linkMode, bytes: 0, digest: 'tree/0/0' },
    },
  });
  // `assertMigrated` hashes every moved file, which is what this test must not do.
  assert.equal((await migratePaths(f.options, 'apply')).status, 'complete');
  assert.equal((await info(path.join(target, 'huge.bin')))?.size, 2 ** 40);
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
  assert.equal((await info(huge))?.size, 2 ** 40);
});

test('a move to another volume hashes every file and checks space both ways', async (t) => {
  const volume = await secondVolume(t);
  if (!volume) return t.skip('no second volume');
  const f = await fixture(t);
  const task = path.join(f.archive, 'run-a/old-generation');
  const bulk = Buffer.alloc(4 << 20, 7);
  await put(path.join(task, 'bulk.bin'), bulk.toString('latin1'));
  const original = await inventory(f.archive);
  const options = { ...f.options, data: path.join(volume, 'farm') };
  const plan = await migratePaths(options, 'plan');
  assert.deepEqual(plan.conflicts, []);
  const move = moveOf(plan, task);
  assert.equal(move.method, 'copy');
  assert.equal(move.linksOnly, undefined);
  assert.equal(move.bytes, bulk.length + 'archived proof\n'.length);
  assert.equal(move.expected['bulk.bin'].digest, createHash('sha256').update(bulk).digest('hex'));
  assert.ok(plan.steps.some((step) => step.kind === 'move' && step.method === 'rename'));
  const small = { availableBytes: async () => 3 << 20 };
  await assert.rejects(migratePaths(options, 'apply', small), /Insufficient free space/);
  await assertLegacy(f);
  await assertMigrated(f, await migratePaths(options, 'apply'));
  await assert.rejects(migratePaths(options, 'rollback', small), /Insufficient free space/);
  await migratePaths(options, 'rollback');
  await assertLegacy(f);
  assert.deepEqual(await inventory(f.archive), original);
});

test('links already broken outside the home are all listed, moved and restored', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.archive, 'run-a/old-generation/task');
  await mkdir(task);
  const gone = path.join(f.root, 'sessions/gone');
  const looped = path.join(f.root, 'loop');
  await symlink(looped, looped);
  const links = {
    [path.join(task, 'first')]: gone,
    [path.join(task, 'second')]: `${gone}/deeper`,
    [path.join(task, 'relative')]: '../../../../missing',
    [path.join(task, 'cycle')]: looped,
    [path.join(f.archive, 'loose')]: gone,
  };
  for (const [link, text] of Object.entries(links)) await symlink(text, link);
  const plan = await migratePaths(f.options, 'plan');
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(
    warnings(plan)
      .map((entry) => entry.path)
      .sort(),
    Object.keys(links).sort(),
  );
  assert.match(warnings(plan)[0].reason, /already broken/);
  const applied = await migratePaths(f.options, 'apply');
  await assertMigrated(f, applied);
  for (const [link, text] of Object.entries(links)) {
    const moved = path.join(applied.dataRoot, 'run-archive', path.relative(f.archive, link));
    assert.equal(await readlink(moved), text);
  }
  await migratePaths(f.options, 'rollback');
  for (const [link, text] of Object.entries(links)) assert.equal(await readlink(link), text);
  await assertLegacy(f);
});

test('every link the migration would break or redirect is reported', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.archive, 'run-a/old-generation/task');
  await mkdir(task);
  await put(path.join(f.root, 'outside.txt'), 'outside');
  // Missing now, but this text would find a file from the new location.
  await put(path.join(f.home, 'data/decoy.txt'), 'decoy');
  await symlink('../../../../outside.txt', path.join(task, 'escape-a'));
  await symlink('../../../../outside.txt', path.join(task, 'escape-b'));
  await symlink('../../../../decoy.txt', path.join(task, 'found'));
  await symlink(path.join(f.home, 'removed'), path.join(task, 'into-home'));
  await symlink(path.join(f.root, 'gone'), path.join(task, 'tolerated'));
  const before = await inventory(f.root);
  const plan = await migratePaths(f.options, 'plan');
  assert.equal(plan.conflicts.length, 4, plan.conflicts.join('\n'));
  for (const expected of [
    /would dangle: .*escape-a/,
    /would dangle: .*escape-b/,
    /target would change: .*found/,
    /already broken: .*into-home/,
  ])
    assert.match(plan.conflicts.join('\n'), expected);
  assert.deepEqual(
    warnings(plan).map((entry) => entry.path),
    [path.join(task, 'tolerated')],
  );
  await assert.rejects(migratePaths(f.options, 'apply'), /escape-a[^]*escape-b/);
  assert.deepEqual(await inventory(f.root), before);
});

for (const finish of ['apply', 'rollback'] as const)
  test(`a rename killed before its links are rewritten finishes: ${finish}`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.home, 'runner-profiles');
    await put(path.join(task, 'proof'), 'proof');
    for (const name of ['a', 'b']) await symlink(path.join(task, 'proof'), path.join(task, name));
    const before = await inventory(task);
    const interrupted = migratePaths(f.options, 'apply', {
      async checkpoint(plan, index) {
        const step = plan.steps[index];
        if (step.kind !== 'move' || step.source !== task || step.status !== 'running') return;
        await mkdir(path.dirname(step.target), { recursive: true });
        await rename(step.source, step.target);
        await symlink(
          path.join(step.target, 'proof'),
          `${step.target}/a.migrate-${plan.id}.partial`,
        );
        throw new Error('killed');
      },
    });
    await assert.rejects(interrupted, /killed/);
    const plan = await migratePaths(f.options, finish);
    if (finish === 'apply') {
      const { target } = moveOf(plan, task);
      for (const name of ['a', 'b']) {
        assert.equal(await readlink(path.join(target, name)), path.join(target, 'proof'));
        assert.equal(await readFile(path.join(target, name), 'utf8'), 'proof');
      }
      await migratePaths(f.options, 'rollback');
    }
    assert.deepEqual(await inventory(task), before);
    await assertLegacy(f);
  });

test('rollback of a renamed tree keeps what changed after the migration', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.home, 'runner-profiles');
  await put(path.join(task, 'proof'), 'proof');
  const links = ['kept', 'deleted', 'edited'].map((name) => path.join(task, name));
  for (const link of links) await symlink(path.join(task, 'proof'), link);
  const { target } = moveOf(await migratePaths(f.options, 'apply'), task);
  await put(path.join(target, 'added'), 'added');
  await rm(path.join(target, 'deleted'));
  await rm(path.join(target, 'edited'));
  await symlink('added', path.join(target, 'edited'));
  await migratePaths(f.options, 'rollback');
  assert.equal(await readlink(links[0]), path.join(task, 'proof'));
  assert.equal(await info(links[1]), undefined);
  assert.equal(await readlink(links[2]), 'added');
  assert.equal(await readFile(path.join(task, 'added'), 'utf8'), 'added');
  await assertLegacy(f);
});

test('links in a read-only directory are rewritten and its mode is kept', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.home, 'runner-profiles');
  const sealed = path.join(task, 'sealed');
  await put(path.join(sealed, 'proof'), 'proof');
  await symlink(path.join(sealed, 'proof'), path.join(sealed, 'link'));
  await chmod(sealed, 0o555);
  const before = await inventory(task);
  let target = task;
  try {
    const plan = await migratePaths(f.options, 'plan');
    assert.equal(moveOf(plan, task).method, 'rename');
    // Killed with the directory still writable: the next run must seal it again.
    const interrupted = migratePaths(f.options, 'apply', {
      async checkpoint(running, index) {
        const step = running.steps[index];
        if (step.kind !== 'move' || step.source !== task || step.status !== 'running') return;
        target = step.target;
        await mkdir(path.dirname(target), { recursive: true });
        await rename(task, target);
        await chmod(path.join(target, 'sealed'), 0o755);
        throw new Error('killed');
      },
    });
    await assert.rejects(interrupted, /killed/);
    await migratePaths(f.options, 'apply');
    const moved = path.join(target, 'sealed');
    assert.equal(await readlink(path.join(moved, 'link')), path.join(moved, 'proof'));
    assert.equal((await info(moved))!.mode & 0o777, 0o555);
    await migratePaths(f.options, 'rollback');
    assert.deepEqual(await inventory(task), before);
  } finally {
    for (const root of [task, target])
      if (await info(path.join(root, 'sealed'))) await chmod(path.join(root, 'sealed'), 0o755);
  }
});

for (const change of ['edited', 'added'] as const)
  test(`a link ${change} between an interruption and its resume refuses the rename`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.home, 'runner-profiles');
    await put(path.join(task, 'proof'), 'proof');
    await put(path.join(f.home, 'outside'), 'outside');
    await symlink('proof', path.join(task, 'link'));
    const interrupted = migratePaths(f.options, 'apply', {
      checkpoint: async () => {
        throw new Error('interrupted');
      },
    });
    await assert.rejects(interrupted, /interrupted/);
    const link = path.join(task, change === 'edited' ? 'link' : 'new-link');
    if (change === 'edited') await rm(link);
    await symlink('../outside', link);
    await assert.rejects(migratePaths(f.options, 'apply'), /Migration links changed: .*profiles/);
    assert.equal(await readFile(link, 'utf8'), 'outside');
    await migratePaths(f.options, 'rollback');
    await assertLegacy(f);
  });

test('rollback restores a link whose target became a symlink after the migration', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.home, 'runner-profiles');
  const current = path.join(task, 'current');
  await put(current, 'v1');
  await symlink(current, path.join(task, 'link'));
  const { target } = moveOf(await migratePaths(f.options, 'apply'), task);
  await put(path.join(target, 'v2'), 'v2');
  await rm(path.join(target, 'current'));
  await symlink('v2', path.join(target, 'current'));
  await migratePaths(f.options, 'rollback');
  assert.equal(await readlink(path.join(task, 'link')), current);
  assert.equal(await readFile(path.join(task, 'link'), 'utf8'), 'v2');
});

test('a broken link to something the migration creates is a conflict', async (t) => {
  const f = await fixture(t);
  const options = { ...f.options, targetHome: path.join(f.root, 'renamed') };
  const task = path.join(f.archive, 'run-a/old-generation');
  const names = ['config/instance.json', 'config', 'backups'];
  for (const [index, name] of names.entries())
    await symlink(path.join(options.targetHome, name), path.join(task, `link-${index}`));
  const plan = await migratePaths(options, 'plan');
  assert.deepEqual(warnings(plan), []);
  assert.equal(plan.conflicts.length, names.length, plan.conflicts.join('\n'));
  for (const conflict of plan.conflicts) assert.match(conflict, /target would change: .*link-/);
});
