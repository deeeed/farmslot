import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { mock, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { migratePaths, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  fixture,
  saveJournal,
} from './paths-migrate.test-support.js';
import { info } from './paths-migrate-io.js';
import { assertFreeSpace } from './paths-migrate-space.js';

/** Room for the journal and rewrites, not for the 4 MiB the original volume needs back. */
const SMALL = { availableBytes: async () => 3 << 20 };

async function crossVolume(t: TestContext) {
  const f = await fixture(t);
  const bulk = path.join(f.home, 'task-pins/pin/task/bulk.bin');
  await fs.writeFile(bulk, Buffer.alloc(4 << 20, 1));
  const plan = await planMigration(f.options);
  for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
  await saveJournal(plan);
  const move = plan.steps.find(
    (step) => step.kind === 'move' && step.expected['pin/task/bulk.bin'],
  );
  assert.ok(move?.kind === 'move');
  return { f, bulk, move };
}

test('cross-volume journal verifies files and tree bytes before deleting; rollback copies back', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
  await saveJournal(plan);
  await assertMigrated(f, await migratePaths(f.options, 'apply'));
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
});

for (const stop of ['move', 'write'] as const)
  test(`killed apply after a ${stop} step resumes the saved journal`, async (t) => {
    const f = await fixture(t);
    const child = fork(
      fileURLToPath(new URL('./paths-migrate.fixture.ts', import.meta.url)),
      [JSON.stringify(f.options), stop],
      { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const event = await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => {
        throw new Error(stderr);
      }),
    ]);
    assert.ok(event);
    child.kill('SIGKILL');
    await once(child, 'exit');
    const resumed = await migratePaths(f.options, 'apply');
    await assertMigrated(f, resumed);
    await migratePaths(f.options, 'rollback');
    await assertLegacy(f);
  });

test('rollback refuses when the original volume cannot hold what it copies back', async (t) => {
  const { f, bulk, move } = await crossVolume(t);
  await assertMigrated(f, await migratePaths(f.options, 'apply'));
  await assert.rejects(migratePaths(f.options, 'rollback', SMALL), /Insufficient free space/);
  assert.equal(await info(bulk), undefined);
  await assertMigrated(f, await migratePaths(f.options, 'apply'));
  assert.ok(await info(move.target));
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
  assert.equal((await info(bulk))?.size, 4 << 20);
});

test('rollback counts whole blocks for small files and one rewrite copy at a time', async (t) => {
  const f = await fixture(t);
  const { bsize } = await fs.statfs(f.root);
  const plan = await planMigration(f.options);
  const move = plan.steps.find((step) => step.kind === 'move');
  assert.ok(move);
  move.method = 'copy';
  move.status = 'done';
  await fs.cp(move.source, move.target, { recursive: true });
  await fs.rm(move.source, { recursive: true });
  move.expected = Object.fromEntries(
    Array.from({ length: 1000 }, (_, i) => [
      `${i}`,
      { kind: 'file', mode: 0o600, bytes: 1, digest: '' },
    ]),
  );
  const need = async (steps: typeof plan.steps) => {
    const error: unknown = await assertFreeSpace(
      { ...plan, steps },
      'rollback',
      async () => 0,
    ).then(
      () => assert.fail('no space must refuse'),
      (reason: unknown) => reason,
    );
    return Number(/need (\d+) bytes/.exec(String(error))?.[1]);
  };
  const journal = await need([{ ...move, status: 'undone' }]);
  assert.ok((await need([move])) - journal > 999 * bsize);

  const rewrite: (typeof plan.steps)[number] = {
    kind: 'write',
    target: path.join(f.home, 'document.json'),
    before: { bytes: 100 << 20, digest: 'a'.repeat(64) },
    after: { bytes: 100 << 20, digest: 'b'.repeat(64) },
    content: { kind: 'inline', body: '' },
    mode: 0o600,
    rewrites: [],
    status: 'done',
    backup: path.join(f.home, 'backup'),
  };
  const ten = await need(Array.from({ length: 10 }, () => rewrite));
  assert.ok(ten >= 100 << 20 && ten < 101 << 20, `${ten}`);
});

test('rollback does not charge for originals an interrupted copy left in place', async (t) => {
  const { f, bulk, move } = await crossVolume(t);
  const interrupted = migratePaths(f.options, 'apply', {
    checkpoint: async (plan, index) => {
      const step = plan.steps[index];
      if (step.target !== move.target || step.status !== 'done') return;
      // As if killed after installing the copy, before removing its source.
      await fs.cp(move.target, move.source, { recursive: true });
      throw new Error('interrupted before source removal');
    },
  });
  await assert.rejects(interrupted, /interrupted before source removal/);
  await migratePaths(f.options, 'rollback', SMALL);
  await assertLegacy(f);
  assert.equal((await info(bulk))?.size, 4 << 20);
});

test('rollback resumes after interruption during cross-volume target removal', async (t) => {
  const f = await fixture(t);
  const plan = await planMigration(f.options);
  for (const step of plan.steps) if (step.kind === 'move') step.method = 'copy';
  await saveJournal(plan);
  await migratePaths(f.options, 'apply');
  const move = plan.steps.find(
    (step) => step.kind === 'move' && step.source.endsWith('/task-pins'),
  );
  assert.ok(move && move.kind === 'move');
  const original = fs.rm;
  const patched = mock.method(
    fs,
    'rm',
    async (file: Parameters<typeof fs.rm>[0], options: Parameters<typeof fs.rm>[1]) => {
      if (file === move.target) {
        await original(path.join(move.target, 'pin/provenance.json'));
        throw new Error('interrupted target removal');
      }
      return original(file, options);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(migratePaths(f.options, 'rollback'), /interrupted target removal/);
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
  assert.equal(await info(move.target), undefined);
});
