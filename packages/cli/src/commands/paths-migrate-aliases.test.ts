import assert from 'node:assert/strict';
import fs, { mkdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  copyMoves,
  fixture,
  put,
  saveJournal,
} from './paths-migrate.test-support.js';
import { info, inventory } from './paths-migrate-io.js';

test('sibling alias traversal refuses at plan without mutation', async (t) => {
  const f = await fixture(t);
  const task = path.join(f.archive, 'task');
  await put(path.join(task, 'dir/proof.txt'), 'sibling proof');
  await symlink('task/dir', path.join(f.archive, 'alias'));
  await symlink('../alias', path.join(task, 'through'));
  await symlink(`${task}/through/proof.txt`, path.join(task, 'proof-link'));
  assert.equal(await readFile(path.join(task, 'proof-link'), 'utf8'), 'sibling proof');
  const before = await inventory(f.root);
  const plan = await planMigration(f.options);
  assert.match(plan.conflicts.join('\n'), /symlink traverses another migration source/);
  assert.deepEqual(await inventory(f.root), before);
  await assert.rejects(
    migratePaths(f.options, 'apply'),
    /symlink traverses another migration source/,
  );
  assert.deepEqual(await inventory(f.root), before);
});

for (const partial of [false, true])
  test(`sibling alias journal refuses apply and rollback identically, partial=${partial}`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.archive, 'task');
    await put(path.join(task, 'dir/proof.txt'), 'sibling proof');
    await symlink('task/dir', path.join(f.archive, 'alias'));
    await symlink('../alias', path.join(task, 'through'));
    await symlink(`${task}/through/proof.txt`, path.join(task, 'proof-link'));
    const plan = await planMigration(f.options);
    // Reproduce a journal accepted by the previous implementation.
    plan.conflicts = [];
    const alias = plan.steps.find(
      (step) => step.kind === 'move' && step.source === path.join(f.archive, 'alias'),
    );
    assert.ok(alias && alias.kind === 'move');
    if (partial) {
      await mkdir(path.dirname(alias.target), { recursive: true });
      await fs.rename(alias.source, alias.target);
      alias.status = 'done';
      plan.status = 'applying';
    }
    await saveJournal(plan);
    const before = await inventory(f.root);
    const refusal = {
      message: [
        [alias.source, task],
        [path.join(task, 'proof-link'), alias.source],
        [path.join(task, 'through'), alias.source],
      ]
        .map(
          ([link, at]) => `Migration symlink traverses another migration source: ${link} -> ${at}`,
        )
        .join('\n'),
    };
    for (const mode of ['apply', 'rollback'] as const) {
      await assert.rejects(migratePaths(f.options, mode), refusal);
      assert.deepEqual(await inventory(f.root), before);
    }
  });

for (const copy of [false, true])
  test(`internal alias chain resumes between sibling moves and rolls back, copy=${copy}`, async (t) => {
    const f = await fixture(t);
    const sibling = path.join(f.archive, 'a-sibling');
    const task = path.join(f.archive, 'task');
    await put(sibling, 'first sibling');
    await put(path.join(task, 'dir/proof.txt'), 'internal proof');
    await symlink('dir', path.join(task, 'alias'));
    await symlink('alias', path.join(task, 'through'));
    const original = `${task}/through/proof.txt`;
    await symlink(original, path.join(task, 'proof-link'));
    const expected = await inventory(task);
    const plan = await planMigration(f.options);
    assert.deepEqual(plan.conflicts, []);
    if (copy) await copyMoves(plan);
    await saveJournal(plan);
    await assert.rejects(
      migratePaths(f.options, 'apply', {
        async checkpoint(saved, index) {
          const step = saved.steps[index];
          if (step.kind === 'move' && step.source === sibling && step.status === 'done')
            throw new Error('interrupted between siblings');
        },
      }),
      /interrupted between siblings/,
    );
    assert.equal(await info(sibling), undefined);
    assert.equal(await readFile(path.join(task, 'proof-link'), 'utf8'), 'internal proof');
    const resumed = await migratePaths(f.options, 'apply');
    const movedTask = path.join(resumed.dataRoot, 'run-archive/task');
    for (const link of ['alias/proof.txt', 'through/proof.txt', 'proof-link'])
      assert.equal(await readFile(path.join(movedTask, link), 'utf8'), 'internal proof');
    assert.equal(
      await fs.readlink(path.join(movedTask, 'proof-link')),
      path.join(movedTask, 'dir/proof.txt'),
    );
    await migratePaths(f.options, 'rollback');
    for (const link of ['alias/proof.txt', 'through/proof.txt', 'proof-link'])
      assert.equal(await readFile(path.join(task, link), 'utf8'), 'internal proof');
    assert.equal(await fs.readlink(path.join(task, 'proof-link')), original);
    assert.deepEqual(await inventory(task), expected);
    assert.equal(await readFile(sibling, 'utf8'), 'first sibling');
    await assertLegacy(f);
  });

for (const target of [
  'missing',
  'cycle',
  'moving-external',
  'missing-before-parent',
  'file-before-parent',
  'file-trailing-slash',
  'escaping-alias',
] as const)
  test(`dangling migration link refuses before mutation: ${target}`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.archive, 'run-a/old-generation/task');
    await mkdir(task);
    const link = path.join(task, 'bad-link');
    const outside = path.join(f.root, 'external');
    await mkdir(path.join(outside, 'nested'), { recursive: true });
    await put(path.join(outside, 'proof.txt'), 'external proof');
    await symlink(path.join(outside, 'nested'), path.join(task, 'alias'));
    const targets = {
      missing: path.join(task, 'missing'),
      'missing-before-parent': `${task}/missing/../proof.txt`,
      'file-before-parent': `${task}/proof.txt/../proof.txt`,
      'file-trailing-slash': `${task}/proof.txt/`,
      'escaping-alias': `${task}/alias/../proof.txt`,
      cycle: link,
      'moving-external': path.join(f.home, 'task-pins/pin/provenance.json'),
    };
    await put(path.join(task, 'proof.txt'), 'proof');
    await symlink(targets[target], link);
    const before = await inventory(f.root);
    await assert.rejects(migratePaths(f.options, 'apply'), /symlink|link/i);
    assert.deepEqual(await inventory(f.root), before);
    await assertLegacy(f);
  });
