import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import { migratePaths, planMigration } from './paths-migrate.js';
import {
  assertLegacy,
  assertMigrated,
  fixture,
  saveJournal,
} from './paths-migrate.test-support.js';
import { info } from './paths-migrate-io.js';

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
