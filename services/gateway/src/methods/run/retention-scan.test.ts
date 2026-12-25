import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { DAY_MS, type RunRetentionRoots } from '../../runs/retention.js';
import {
  createRun,
  persistRunNow,
  runsDirectory,
  runSessionArchiveDir,
  updateRun,
} from '../../runs/store.js';

import { RUN_RETENTION_DEPS, type RunRetentionDeps, runRetentionPass } from './retention.js';

const deps: RunRetentionDeps = {
  ...RUN_RETENTION_DEPS,
  holdsSlot: async () => false,
  retentionDays: () => 7,
  withBundleLock: async (operation) => operation(),
};
const settledAt = new Date(Date.now() - 30 * DAY_MS);
const settled = { status: 'done', completedAt: settledAt.toISOString() } as const;

async function storage(t: test.TestContext): Promise<{ tmp: string; roots: RunRetentionRoots }> {
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'retention-scan-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, 'archive'));
  return {
    tmp,
    roots: {
      archiveRoot: path.join(tmp, 'archive'),
      runsDir: runsDirectory(),
      sessionArchive: runSessionArchiveDir,
      taskRoots: [path.join(tmp, 'tasks')],
      taskPins: path.join(tmp, 'pins'),
      nativeSessions: path.join(tmp, 'native'),
      reviewWorkspaces: path.join(tmp, 'review-workspaces'),
    },
  };
}

async function runWith(ticketOrPr: string, update: Partial<Run>): Promise<Run> {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'farmslot-farm',
    mode: 'autonomous',
    ticketOrPr,
  });
  updateRun(run.id, update);
  await persistRunNow(run);
  return run;
}

async function taskDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'TASK.md'), 'task');
  return path.join(dir, 'TASK.md');
}

async function oldPin(roots: RunRetentionRoots, name: string, dir: string): Promise<string> {
  const provenance = path.join(roots.taskPins, name, 'provenance.json');
  await mkdir(path.dirname(provenance), { recursive: true });
  await writeFile(provenance, JSON.stringify({ taskDir: dir }));
  await utimes(provenance, settledAt, settledAt);
  return path.dirname(provenance);
}

test('reading a live run does not repeat for every run archived by an earlier pass', async (t) => {
  const { tmp, roots } = await storage(t);
  const live = await runWith('SCAN-LIVE', { status: 'monitoring' });
  const taskFile = path.join(tmp, 'tasks', 'live', 'TASK.md');
  let reads = 0;
  Object.defineProperty(live, 'taskFile', {
    configurable: true,
    enumerable: true,
    get: () => {
      reads++;
      return taskFile;
    },
  });
  const passReads = async () => {
    reads = 0;
    await runRetentionPass({ apply: true, roots }, deps);
    return reads;
  };
  const archiveMore = async (count: number) => {
    for (let i = 0; i < count; i++)
      await runWith('SCAN-ARCHIVED', {
        ...settled,
        taskFile: path.join(tmp, 'tasks', `gone-${count}-${i}`, 'TASK.md'),
      });
  };
  await archiveMore(2);
  const few = await passReads();
  assert.ok(few > 0);
  await archiveMore(20);
  assert.equal(await passReads(), few);
});

test('a live run that takes over a task directory during the pass keeps it and its pin', async (t) => {
  const { tmp, roots } = await storage(t);
  // `turn`: once the candidate's turn began. `size`: after its paths were first weighed.
  for (const moment of ['turn', 'size'] as const) {
    const dir = path.join(tmp, 'tasks', moment);
    const taskFile = await taskDir(dir);
    const other = await taskDir(path.join(tmp, 'tasks', `${moment}-other`));
    const done = await runWith('SCAN-DONE', { ...settled, taskFile, activeTaskFile: other });
    const pin = await oldPin(roots, moment, dir);
    const live = await runWith('SCAN-TAKES-OVER', { status: 'monitoring' });
    const takeOver = () => updateRun(live.id, { taskFile });
    let turns = 0;
    const session = roots.sessionArchive(done.id);
    await mkdir(session, { recursive: true });
    const result = await runRetentionPass(
      { apply: true, roots },
      {
        ...deps,
        holdsSlot: async (run) => {
          if (run.id !== done.id || ++turns !== 2) return false;
          if (moment === 'turn') takeOver();
          // The pass continues with this candidate first; the live run changes while it reads disk.
          else setImmediate(takeOver);
          return false;
        },
      },
    );
    assert.equal(turns, 2);
    assert.equal(live.taskFile, taskFile);
    assert.ok(existsSync(taskFile), `${moment}: the live run keeps its task`);
    assert.ok(existsSync(pin), `${moment}: the live run keeps its pin`);
    if (moment === 'turn') assert.ok(result.paths['task-dirs'].includes(path.dirname(other)));
  }
});

test('an unreadable task directory and its pin stay until they can be read', async (t) => {
  const { tmp, roots } = await storage(t);
  const locked = path.join(tmp, 'tasks', 'locked');
  const dir = path.join(locked, 'task');
  const taskFile = await taskDir(dir);
  const other = path.dirname(await taskDir(path.join(tmp, 'tasks', 'readable')));
  const run = await runWith('SCAN-LOCKED', {
    ...settled,
    taskFile,
    activeTaskFile: path.join(other, 'TASK.md'),
  });
  const pin = await oldPin(roots, 'locked', dir);
  await chmod(locked, 0);
  const first = await runRetentionPass({ apply: true, roots }, deps).finally(() =>
    chmod(locked, 0o755),
  );
  assert.deepEqual(first.paths['task-dirs'], [other], 'other storage of the run still moves');
  assert.ok(existsSync(taskFile) && existsSync(pin));
  const second = await runRetentionPass({ apply: true, roots }, deps);
  assert.ok(second.runs.includes(run.id));
  assert.equal(existsSync(dir) || existsSync(pin), false);
});
