import assert from 'node:assert/strict';
import fs, { mkdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { mock } from 'node:test';

import './paths-migrate.test-home.js';

import { migratePaths, planMigration } from './paths-migrate.js';
import { assertLegacy, fixture, put, saveJournal } from './paths-migrate.test-support.js';
import { inventory } from './paths-migrate-io.js';

for (const originalKind of ['absolute', 'relative'] as const)
  test(`legacy bin links follow moved CLI distribution and roll back: ${originalKind}`, async (t) => {
    const f = await fixture(t);
    const cli = path.join(
      f.root,
      '.local/share/farmslot-cli/revision/packages/cli/bin/farmslot.mjs',
    );
    await put(cli, 'synthetic CLI entrypoint');
    const links = [];
    for (const directory of ['.local/bin', '.npm-global/bin']) {
      const bin = path.join(f.root, directory);
      await mkdir(bin, { recursive: true });
      const link = path.join(bin, 'farmslot');
      const original = originalKind === 'relative' ? path.relative(bin, cli) : cli;
      await symlink(original, link);
      const unrelated = path.join(bin, 'other');
      const otherTarget = path.join(f.checkout, 'slot/.farmslot-runtime/context.json');
      await symlink(otherTarget, unrelated);
      const dangling = path.join(bin, 'dangling');
      const missing = path.join(path.dirname(cli), 'missing.mjs');
      await symlink(missing, dangling);
      links.push({ link, original, unrelated, otherTarget, dangling, missing });
    }
    const plan = await planMigration(f.options);
    assert.deepEqual(plan.conflicts, []);
    for (const { link, unrelated, dangling } of links) {
      assert.ok(
        plan.steps.some((step) => step.kind === 'symlink' && step.target === link),
        `missing relink for ${link}`,
      );
      assert.ok(!plan.steps.some((step) => step.target === unrelated || step.target === dangling));
    }
    const markerIndex = plan.steps.findIndex(
      (step) => step.target === path.join(f.home, 'config/instance.json'),
    );
    assert.ok(plan.steps.every((step, index) => step.kind !== 'symlink' || index < markerIndex));
    await saveJournal(plan);
    await migratePaths(f.options, 'apply');
    for (const { link, unrelated, otherTarget, dangling, missing } of links) {
      const moved = path.join(f.home, 'code/cli/revision/packages/cli/bin/farmslot.mjs');
      assert.equal(await fs.readlink(link), moved);
      assert.equal(await realpath(link), moved);
      assert.equal(await readFile(link, 'utf8'), 'synthetic CLI entrypoint');
      assert.equal(await fs.readlink(unrelated), otherTarget);
      assert.equal(await fs.readlink(dangling), missing);
    }
    await migratePaths(f.options, 'rollback');
    for (const { link, original, unrelated, otherTarget, dangling, missing } of links) {
      assert.equal(await fs.readlink(link), original);
      assert.equal(await realpath(link), cli);
      assert.equal(await readFile(link, 'utf8'), 'synthetic CLI entrypoint');
      assert.equal(await fs.readlink(unrelated), otherTarget);
      assert.equal(await fs.readlink(dangling), missing);
    }
  });

interface OriginalBinLink {
  link: string;
  before: string;
}

for (const replaced of [false, true])
  test(`interrupted rollback mid-relink resumes with exact link text: replaced=${replaced}`, async (t) => {
    const f = await fixture(t);
    const cli = path.join(f.root, '.local/share/farmslot-cli/revision/cli.mjs');
    await put(cli, 'synthetic CLI entrypoint');
    const links: OriginalBinLink[] = [];
    for (const directory of ['.local/bin', '.npm-global/bin']) {
      const link = path.join(f.root, directory, 'farmslot');
      await mkdir(path.dirname(link), { recursive: true });
      const before = path.relative(path.dirname(link), cli);
      await symlink(before, link);
      links.push({ link, before });
    }
    await migratePaths(f.options, 'apply');
    const original = fs.rename;
    // Rollback visits npm-global first, then interrupts on the remaining local link.
    const patched = mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
      if (args[1] === links[0].link) {
        if (replaced) await original(...args);
        throw new Error('interrupted rollback relink');
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(migratePaths(f.options, 'rollback'), /interrupted rollback relink/);
    } finally {
      patched.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await fs.readlink(links[1].link), links[1].before);
    assert.equal(
      await fs.readlink(links[0].link),
      replaced ? links[0].before : path.join(f.home, 'code/cli/revision/cli.mjs'),
    );
    await migratePaths(f.options, 'rollback');
    for (const { link, before } of links) {
      assert.equal(await fs.readlink(link), before);
      assert.equal(await realpath(link), cli);
      assert.equal(await readFile(link, 'utf8'), 'synthetic CLI entrypoint');
    }
    await assertLegacy(f);
  });

test('changed legacy bin link refuses before migration mutation', async (t) => {
  const f = await fixture(t);
  const cli = path.join(f.root, '.local/share/farmslot-cli/revision/cli.mjs');
  const link = path.join(f.root, '.local/bin/farmslot');
  await put(cli, 'synthetic CLI entrypoint');
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(cli, link);
  const plan = await planMigration(f.options);
  await saveJournal(plan);
  await rm(link);
  await symlink(f.payload, link);
  const before = await inventory(f.root);
  await assert.rejects(migratePaths(f.options, 'apply'), /Migration link changed/);
  assert.deepEqual(await inventory(f.root), before);
});
