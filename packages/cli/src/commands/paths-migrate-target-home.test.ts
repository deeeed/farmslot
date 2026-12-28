import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { migratePaths } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  files,
  fixture,
  put,
  saveJournal,
} from './paths-migrate.test-support.js';
import { createDirectory, info, inventory } from './paths-migrate-io.js';
import { json } from './paths-migrate-rewrite.js';

async function renameFixture(t: TestContext) {
  const f = await fixture(t);
  const targetHome = path.join(f.root, 'renamed');
  await chmod(f.home, 0o700);
  // Contents an in-place migration leaves alone, including references to the home itself.
  await put(path.join(f.home, 'sources.json'), { root: f.home, gone: `${f.home}/removed/file` });
  await put(path.join(f.home, 'opaque.json'), '{opaque declaration}');
  await put(path.join(f.home, 'state/unindexed/note.txt'), 'kept');
  await put(path.join(f.home, 'data/loose.txt'), 'kept');
  await put(path.join(f.home, 'backups/manual/old.txt'), 'kept');
  await put(path.join(f.home, 'gateway.log'), 'loose log');
  await put(path.join(f.home, 'logs/run.log'), 'kept log');
  await mkdir(path.join(f.home, 'datasets'), { mode: 0o750 });
  await put(path.join(f.home, 'native-sessions/sessions/a.journal'), {
    info: { cwd: `${f.home}/elsewhere` },
  });
  await put(
    path.join(f.home, 'native-sessions/sessions/a.journal'),
    JSON.stringify({ info: { cwd: `${f.home}/elsewhere` } }) + '\n',
  );
  return { ...f, targetHome, options: { ...f.options, targetHome } };
}

test('a renamed home moves completely, rewrites its own path and rolls back', async (t) => {
  const f = await renameFixture(t);
  const before = await inventory(f.home);
  const plan = await migratePaths(f.options, 'apply');
  assert.equal(plan.sourceHome, f.home);
  assert.equal(plan.targetHome, f.targetHome);
  assert.equal(await info(f.home), undefined);
  assert.equal((await lstat(f.targetHome)).mode & 0o777, 0o700);
  await assertMigrated({ ...f, home: f.targetHome }, plan);
  assert.equal(resolveFarmPaths({ home: f.targetHome, role: 'node', env: {} }).instance, 'renamed');
  assert.deepEqual(await json(path.join(f.targetHome, 'config/sources.json')), {
    root: f.targetHome,
    gone: `${f.targetHome}/removed/file`,
  });
  assert.equal(
    await readFile(path.join(f.targetHome, 'state/logs/gateway.log'), 'utf8'),
    'loose log',
  );
  assert.equal(await readFile(path.join(f.targetHome, 'state/logs/run.log'), 'utf8'), 'kept log');
  for (const name of [
    'state/unindexed/note.txt',
    'data/loose.txt',
    'backups/source-home/manual/old.txt',
  ])
    assert.equal(await readFile(path.join(f.targetHome, name), 'utf8'), 'kept', name);
  // Only the journal and its backups may still name the old home.
  for (const file of [...(await files(f.targetHome)), ...(await files(f.checkout))])
    if (!file.startsWith(path.join(f.targetHome, 'backups') + path.sep))
      assert.ok(!(await readFile(file, 'utf8')).includes(f.home), file);
  assert.equal((await migratePaths(f.options, 'apply')).id, plan.id);

  // The old home no longer exists, so its replacement alone is enough to roll back.
  const { targetHome, ...renamed } = f.options;
  const undone = await migratePaths({ ...renamed, home: targetHome }, 'rollback');
  assert.equal(undone.status, 'rolled-back');
  assert.deepEqual(await inventory(f.home), before);
  await assertLegacy(f);
  assert.deepEqual(await readdir(targetHome), ['backups']);
  // The retained journal does not make the target count as occupied.
  assert.equal((await migratePaths(f.options, 'apply')).status, 'complete');
});

test('a plain file where a target directory belongs is a named conflict', async (t) => {
  const f = await fixture(t);
  await put(path.join(f.home, 'state/runs'), 'not a directory');
  const plan = await migratePaths(f.options, 'plan');
  assert.match(plan.conflicts.join('\n'), /Target exists|parent is not a directory/);
  await put(path.join(f.home, 'config'), 'not a directory');
  assert.match(
    (await migratePaths(f.options, 'plan')).conflicts.join('\n'),
    /parent is not a directory: .*\/home\/config/,
  );
});

for (const occupied of ['file', 'directory', 'symlink'] as const)
  test(`an occupied target home refuses before mutation: ${occupied}`, async (t) => {
    const f = await renameFixture(t);
    if (occupied === 'file') await put(f.targetHome, 'not a home');
    if (occupied === 'directory') await put(path.join(f.targetHome, 'credentials.json'), {});
    if (occupied === 'symlink') await symlink(f.home, f.targetHome);
    const before = await inventory(f.root);
    if (occupied !== 'symlink')
      assert.match(
        (await migratePaths(f.options, 'plan')).conflicts.join('\n'),
        /already exists and is not empty/,
      );
    await assert.rejects(migratePaths(f.options, 'apply'), /not empty|redirected by symlink/);
    assert.deepEqual(await inventory(f.root), before);
  });

test('an empty target home is accepted; nested homes and a data root to be renamed are not', async (t) => {
  const f = await renameFixture(t);
  await assert.rejects(
    migratePaths({ ...f.options, targetHome: path.join(f.home, 'inner') }, 'plan'),
    /overlap/,
  );
  const inside = await migratePaths({ ...f.options, data: path.join(f.home, 'data') }, 'plan');
  assert.match(inside.conflicts.join('\n'), /Data root is inside the source home/);
  await mkdir(f.targetHome);
  assert.deepEqual((await migratePaths(f.options, 'plan')).conflicts, []);
});

for (const finish of ['apply', 'rollback'] as const)
  test(`an interrupted rename refuses other migrations of its home, then finishes: ${finish}`, async (t) => {
    const f = await renameFixture(t);
    const before = await inventory(f.home);
    await assert.rejects(
      migratePaths(f.options, 'apply', {
        async checkpoint(plan, index) {
          if (index === Math.floor(plan.steps.length / 2)) throw new Error('interrupted');
        },
      }),
      /interrupted/,
    );
    const { targetHome, ...inPlace } = f.options;
    for (const mode of ['plan', 'apply', 'rollback'] as const)
      await assert.rejects(migratePaths(inPlace, mode), /pass --target-home/);
    await assert.rejects(
      migratePaths({ ...f.options, home: f.checkout }, 'apply'),
      /already belongs to a migration/,
    );
    await migratePaths(f.options, finish);
    if (finish === 'apply') {
      assert.equal(await info(f.home), undefined);
      await migratePaths(f.options, 'rollback');
    }
    assert.deepEqual(await inventory(f.home), before);
    assert.deepEqual(await readdir(targetHome), ['backups']);
    await assertLegacy(f);
  });

test('two migrations of one home to different targets cannot both start', async (t) => {
  const f = await renameFixture(t);
  const before = await inventory(f.home);
  const targets = ['first', 'second'].map((name) => path.join(f.root, name));
  const results = await Promise.allSettled(
    targets.map((targetHome) => migratePaths({ ...f.options, targetHome }, 'apply')),
  );
  const winner = results.findIndex((result) => result.status === 'fulfilled');
  assert.ok(winner >= 0);
  const loser = results[1 - winner];
  assert.equal(loser.status, 'rejected');
  // The loser changed nothing and does not hold its target.
  assert.deepEqual(await files(targets[1 - winner]), []);
  await migratePaths({ ...f.options, targetHome: targets[winner] }, 'rollback');
  assert.deepEqual(await inventory(f.home), before);
  await assertLegacy(f);
});

test('a link to a directory the rename removes refuses before mutation', async (t) => {
  const f = await renameFixture(t);
  await put(path.join(f.home, 'runner-profiles/codex/auth.json'), 'opaque');
  await symlink(f.current, path.join(f.home, 'runner-profiles/codex/archive'));
  const before = await inventory(f.root);
  await assert.rejects(migratePaths(f.options, 'apply'), /symlink would dangle/);
  assert.deepEqual(await inventory(f.root), before);
});

for (const name of ['run-archive', 'task-pins'])
  test(`a link that spells ${name} in another case refuses before mutation`, async (t) => {
    const f = await renameFixture(t);
    const respelled = path.join(f.root, 'HOME', name);
    if (!(await info(respelled))) return t.skip('case-sensitive volume');
    await put(path.join(f.home, 'runner-profiles/codex/auth.json'), 'opaque');
    await symlink(respelled, path.join(f.home, 'runner-profiles/codex/link'));
    const before = await inventory(f.root);
    await assert.rejects(migratePaths(f.options, 'apply'), /symlink spells .* differently/);
    assert.deepEqual(await inventory(f.root), before);
  });

test('a created directory is never wider than requested, whatever the umask', async (t) => {
  const f = await fixture(t);
  const prior = process.umask(0o077);
  t.after(() => process.umask(prior));
  const open = path.join(f.root, 'made/open');
  await createDirectory(open, 0o755);
  assert.equal((await lstat(open)).mode & 0o777, 0o755);
  process.umask(0);
  const closed = path.join(f.root, 'made/closed');
  await createDirectory(closed, 0o700);
  assert.equal((await lstat(closed)).mode & 0o777, 0o700);
});

test('a slot checkout inside the source home keeps only its own parents', async (t) => {
  const f = await renameFixture(t);
  const slot = path.join(f.home, 'slots/one');
  await put(path.join(slot, 'work.txt'), 'uncommitted');
  await put(path.join(f.checkout, 'pool/local.json'), { slots: [{ repo: slot }] });
  const before = await inventory(f.home);
  await migratePaths(f.options, 'apply');
  assert.deepEqual(await files(f.home), [path.join(slot, 'work.txt')]);
  assert.deepEqual(await readdir(f.home), ['slots']);
  await migratePaths(f.options, 'rollback');
  assert.deepEqual(await inventory(f.home), before);
});

for (const finish of ['apply', 'rollback'] as const)
  test(`a rewrite killed while streaming leaves nothing that blocks ${finish}`, async (t) => {
    const f = await renameFixture(t);
    const before = await inventory(f.home);
    await assert.rejects(
      migratePaths(f.options, 'apply', {
        async checkpoint(plan, index) {
          const step = plan.steps[index];
          if (step.kind !== 'write' || !step.target.endsWith('a.journal')) return;
          // What SIGKILL leaves: a partial file inside the moved session tree.
          await put(`${step.target}.migrate-${plan.id}.partial`, 'partly written');
          throw new Error('killed');
        },
      }),
      /killed/,
    );
    await migratePaths(f.options, finish);
    if (finish === 'apply') await migratePaths(f.options, 'rollback');
    assert.deepEqual(await inventory(f.home), before);
  });

test('a cross-volume rename copies, then removes, the source home', async (t) => {
  const f = await renameFixture(t);
  const before = await inventory(f.home);
  const plan = await migratePaths(f.options, 'plan');
  for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
  await saveJournal(plan);
  await migratePaths(f.options, 'apply');
  assert.equal(await info(f.home), undefined);
  await migratePaths(f.options, 'rollback');
  assert.deepEqual(await inventory(f.home), before);
});
