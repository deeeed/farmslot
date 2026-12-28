import assert from 'node:assert/strict';
import fs, { mkdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { migratePaths, planMigration } from './paths-migrate.js';
import { assertLegacy, fixture, put, saveJournal } from './paths-migrate.test-support.js';
import { inventory } from './paths-migrate-io.js';

for (const copy of [false, true])
  test(`archive task trees preserve links, empty directories and modes, copy=${copy}`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.archive, 'run-a/old-generation/task');
    await mkdir(path.join(task, 'empty'), { recursive: true });
    await put(path.join(task, 'script'), 'proof');
    await fs.chmod(task, 0o750);
    await fs.chmod(path.join(task, 'empty'), 0o700);
    await fs.chmod(path.join(task, 'script'), 0o751);
    await symlink('script', path.join(task, 'link'));
    const originalTarget = `${task}/empty/../script`;
    await symlink(originalTarget, path.join(task, 'absolute-link'));
    await symlink('absolute-link', path.join(task, 'chain-link'));
    const outside = path.join(f.checkout, 'outside.txt');
    await put(outside, 'outside proof');
    await symlink(outside, path.join(task, 'outside-link'));
    if (!copy) {
      await mkdir(path.join(f.archive, 'empty'));
      await symlink(outside, path.join(f.archive, 'loose-link'));
    }
    const expected = await inventory(task);
    const plan = await planMigration(f.options);
    if (copy) for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
    await saveJournal(plan);
    await migratePaths(f.options, 'apply');
    const movedTask = path.join(plan.dataRoot, 'run-archive/run-a/old-generation/task');
    for (const [link, body] of [
      ['link', 'proof'],
      ['chain-link', 'proof'],
      ['absolute-link', 'proof'],
      ['outside-link', 'outside proof'],
    ])
      assert.equal(await readFile(path.join(movedTask, link), 'utf8'), body);
    assert.equal(
      await fs.readlink(path.join(movedTask, 'absolute-link')),
      path.join(movedTask, 'script'),
    );
    const migrated = await inventory(movedTask);
    assert.deepEqual(migrated, {
      ...expected,
      'absolute-link': { ...expected['absolute-link'], digest: path.join(movedTask, 'script') },
    });
    if (!copy) {
      assert.equal(await fs.readlink(path.join(plan.dataRoot, 'run-archive/loose-link')), outside);
      assert.equal(
        await readFile(path.join(plan.dataRoot, 'run-archive/loose-link'), 'utf8'),
        'outside proof',
      );
      assert.ok((await fs.lstat(path.join(plan.dataRoot, 'run-archive/empty'))).isDirectory());
    }
    await migratePaths(f.options, 'rollback');
    if (!copy) {
      assert.equal(await fs.readlink(path.join(f.archive, 'loose-link')), outside);
      assert.equal(await readFile(path.join(f.archive, 'loose-link'), 'utf8'), 'outside proof');
    }
    for (const [link, body] of [
      ['link', 'proof'],
      ['chain-link', 'proof'],
      ['absolute-link', 'proof'],
      ['outside-link', 'outside proof'],
    ])
      assert.equal(await readFile(path.join(task, link), 'utf8'), body);
    assert.equal(await fs.readlink(path.join(task, 'absolute-link')), originalTarget);
    assert.deepEqual(await inventory(task), expected);
    await assertLegacy(f);
  });

for (const copy of [false, true])
  test(`absolute links resolve symlinks before parent traversal, copy=${copy}`, async (t) => {
    const f = await fixture(t);
    const task = path.join(f.archive, 'run-a/old-generation/task');
    await mkdir(path.join(task, 'dir/nested'), { recursive: true });
    await put(path.join(task, 'proof.txt'), 'lexical decoy');
    await put(path.join(task, 'dir/proof.txt'), 'real target bytes');
    await symlink('dir/nested', path.join(task, 'alias'));
    const original = `${task}/alias/../proof.txt`;
    await symlink(original, path.join(task, 'proof-link'));
    assert.equal(await readFile(path.join(task, 'proof-link'), 'utf8'), 'real target bytes');
    const externalAlias = path.join(f.root, 'external-alias');
    await symlink(path.join(task, 'dir/nested'), externalAlias);
    await symlink(`${externalAlias}/../proof.txt`, path.join(task, 'external-alias-link'));
    const before = await inventory(task);
    const plan = await planMigration(f.options);
    if (copy) for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
    await saveJournal(plan);
    await migratePaths(f.options, 'apply');
    const movedTask = path.join(plan.dataRoot, 'run-archive/run-a/old-generation/task');
    assert.equal(await readFile(path.join(movedTask, 'proof-link'), 'utf8'), 'real target bytes');
    assert.equal(
      await fs.readlink(path.join(movedTask, 'proof-link')),
      path.join(movedTask, 'dir/proof.txt'),
    );
    assert.equal(
      await readFile(path.join(movedTask, 'external-alias-link'), 'utf8'),
      'real target bytes',
    );
    await migratePaths(f.options, 'rollback');
    assert.equal(await readFile(path.join(task, 'proof-link'), 'utf8'), 'real target bytes');
    assert.equal(await fs.readlink(path.join(task, 'proof-link')), original);
    assert.equal(
      await readFile(path.join(task, 'external-alias-link'), 'utf8'),
      'real target bytes',
    );
    assert.deepEqual(await inventory(task), before);
  });
