// A failed run settles like a done one, without an operator archiving it first.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { DAY_MS } from '../../runs/retention.js';
import { storageArchiveManifest } from '../../runs/storage-archive.js';
import {
  createRun,
  deleteRun,
  getRun,
  persistRunNow,
  runsDirectory,
  runSessionArchiveDir,
  updateRun,
} from '../../runs/store.js';

import { RUN_RETENTION_DEPS, runRetentionPass } from './retention.js';

const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY_MS).toISOString();

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'failed-run-retention-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const roots = {
    archiveRoot: path.join(tmp, 'archive'),
    runsDir: runsDirectory(),
    sessionArchive: runSessionArchiveDir,
    taskRoots: [path.join(tmp, 'tasks')],
    taskPins: path.join(tmp, 'pins'),
    nativeSessions: path.join(tmp, 'native'),
    reviewWorkspaces: path.join(tmp, 'review-workspaces'),
    bundles: { id: 'store-1', root: path.join(tmp, 'bundles') },
  };
  await mkdir(roots.archiveRoot);
  const run = async (changes: Partial<Run>) => {
    const { id } = createRun({ flowType: 'fix-bug', project: 'failed-runs', ticketOrPr: 'FAIL-1' });
    const task = path.join(roots.taskRoots[0]!, id);
    await mkdir(task, { recursive: true });
    await writeFile(path.join(task, 'TASK.md'), 'the failed work');
    updateRun(id, { status: 'failed', taskFile: path.join(task, 'TASK.md'), ...changes });
    await persistRunNow(getRun(id)!);
    t.after(async () => {
      updateRun(id, { status: 'done', steps: [], completedAt: ago(0) });
      await deleteRun(id);
    });
    return { id, task };
  };
  const sweep = async () =>
    new Set(
      (
        await runRetentionPass(
          { apply: true, roots, now: NOW },
          {
            ...RUN_RETENTION_DEPS,
            retentionDays: () => 7,
            holdsSlot: async () => false,
            openPrs: async () => [],
            withBundleLock: async (operation) => operation(),
          },
        )
      ).runs,
    );
  return { roots, run, sweep };
}

test('an unarchived failed run is swept once it is old enough, and its record stays live', async (t) => {
  const f = await fixture(t);
  const old = await f.run({ familyId: 'old', completedAt: ago(8) });
  const recent = await f.run({ familyId: 'recent', completedAt: ago(6) });
  const refused = await f.run({
    familyId: 'refused',
    completedAt: ago(8),
    steps: [
      {
        name: 'complete',
        status: 'failed',
        outputs: { gatePrerequisiteRefusal: 'evidence missing' },
      },
    ],
  });
  const swept = await f.sweep();
  assert.ok(swept.has(old.id));
  assert.equal(existsSync(old.task), false);
  const manifest = await readFile(storageArchiveManifest(f.roots.archiveRoot, old.id), 'utf8');
  const [entry] = JSON.parse(manifest).entries;
  assert.equal(await readFile(path.join(entry.destination, 'TASK.md'), 'utf8'), 'the failed work');
  assert.equal(getRun(old.id)?.status, 'failed');
  assert.equal(getRun(old.id)?.archivedAt, undefined);
  assert.ok(!swept.has(recent.id) && existsSync(recent.task));
  assert.ok(existsSync(refused.task), 'a refused completion still owns its worker and storage');
});

test('a recently failed follow-up keeps the storage it would replay from', async (t) => {
  const f = await fixture(t);
  const parent = await f.run({ familyId: 'family', status: 'done', completedAt: ago(20) });
  const child = await f.run({
    familyId: 'family',
    parentRunId: parent.id,
    flowType: 'pr-complete',
    completedAt: ago(1),
  });
  assert.equal((await f.sweep()).size, 0);
  assert.ok(existsSync(parent.task));
  updateRun(child.id, { completedAt: ago(8) });
  assert.deepEqual(await f.sweep(), new Set([parent.id, child.id]));
});
