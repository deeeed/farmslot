import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fsPromises, {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { DAY_MS, type RunRetentionRoots } from '../../runs/retention.js';
import { storageArchiveManifest } from '../../runs/storage-archive.js';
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

test('working out a live run’s paths does not repeat for every run archived by an earlier pass', async (t) => {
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

/** Call `seen` before each async `lstat` of the run pass. */
function onLstat(t: test.TestContext, seen: (file: string) => void) {
  const original = fsPromises.lstat;
  t.mock.method(fsPromises, 'lstat', (...args: Parameters<typeof fsPromises.lstat>) => {
    seen(String(args[0]));
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const [pinned, owner] of [
  [true, 'live run'],
  [false, 'live run'],
  [false, 'finished run holding a slot'],
] as const)
  test(`a task directory ${pinned ? 'with a pin' : 'without a pin'} stays when a ${owner} takes it over through a symlink mid-pass`, async (t) => {
    const { tmp, roots } = await storage(t);
    const dir = path.join(tmp, 'tasks', 'aliased');
    const taskFile = await taskDir(dir);
    const done = await runWith('SCAN-ALIASED', { ...settled, taskFile });
    const pin = pinned ? await oldPin(roots, 'aliased', dir) : undefined;
    const holdsSlot = owner !== 'live run';
    const live = await runWith('SCAN-ALIAS-OWNER', holdsSlot ? settled : { status: 'monitoring' });
    await symlink(path.join(tmp, 'tasks'), path.join(tmp, 'alias'));
    const aliased = path.join(tmp, 'alias', 'aliased', 'TASK.md');
    let turns = 0;
    let taken = false;
    // The pin's check, or without one the size of the selected directory.
    onLstat(t, (file) => {
      if (taken || turns !== 2 || file !== (pin ?? dir)) return;
      taken = true;
      updateRun(live.id, { taskFile: aliased });
    });
    const result = await runRetentionPass(
      { apply: true, roots },
      {
        ...deps,
        holdsSlot: async (run) => {
          if (run.id === done.id) turns++;
          return holdsSlot && run.id === live.id;
        },
      },
    );
    assert.ok(taken, 'the live run took the directory over after it was selected');
    assert.ok(existsSync(aliased), 'the live run still reads its task');
    if (pin) assert.ok(existsSync(pin));
    assert.equal(result.runs.includes(done.id), false);
    // Held through the alias from the start, the directory is not selected, so no intent is written.
    const manifest = storageArchiveManifest(roots.archiveRoot, done.id);
    const written = (await stat(manifest)).mtimeMs;
    await runRetentionPass(
      { apply: true, roots },
      { ...deps, holdsSlot: async (run) => holdsSlot && run.id === live.id },
    );
    assert.equal((await stat(manifest)).mtimeMs, written);
    assert.ok(existsSync(aliased));
  });

test('a task directory recorded through a symlink stays when a live run takes over its real path', async (t) => {
  const { tmp, roots } = await storage(t);
  const taskFile = await taskDir(path.join(tmp, 'real', 'task'));
  await mkdir(roots.taskRoots[0]);
  await symlink(path.join(tmp, 'real'), path.join(roots.taskRoots[0], 'link'));
  const dir = path.join(roots.taskRoots[0], 'link', 'task');
  const done = await runWith('SCAN-LINKED', { ...settled, taskFile: path.join(dir, 'TASK.md') });
  const live = await runWith('SCAN-REAL-OWNER', { status: 'monitoring' });
  let turns = 0;
  let taken = false;
  onLstat(t, (file) => {
    if (taken || turns !== 2 || file !== dir) return;
    taken = true;
    updateRun(live.id, { taskFile });
  });
  const result = await runRetentionPass(
    { apply: true, roots },
    {
      ...deps,
      holdsSlot: async (run) => {
        if (run.id === done.id) turns++;
        return false;
      },
    },
  );
  assert.ok(taken, 'the live run took the directory over after it was selected');
  assert.ok(existsSync(taskFile), 'the live run still reads its task');
  assert.deepEqual(result.paths['task-dirs'], []);
});

test('the dry run lists the task directories and pins the pass moves', async (t) => {
  const { tmp, roots } = await storage(t);
  await symlink(path.join(tmp, 'tasks'), path.join(tmp, 'alias'));
  for (const name of ['free', 'read']) {
    const dir = path.join(tmp, 'tasks', name);
    await runWith('SCAN-PLANNED', { ...settled, taskFile: await taskDir(dir) });
    await oldPin(roots, name, dir);
  }
  const aliased = path.join(tmp, 'alias', 'read', 'TASK.md');
  await runWith('SCAN-READER', { status: 'monitoring', taskFile: aliased });
  const planned = await runRetentionPass({ apply: false, roots }, deps);
  const applied = await runRetentionPass({ apply: true, roots }, deps);
  for (const store of ['task-dirs', 'task-pins'] as const)
    assert.deepEqual(planned.paths[store], applied.paths[store], store);
  assert.deepEqual(applied.paths['task-dirs'], [path.join(tmp, 'tasks', 'free')]);
  assert.ok(existsSync(aliased));
});

for (const parkedFirst of [true, false])
  test(`a finished run with a park record ${parkedFirst ? 'weighed first' : 'weighed last'} keeps the shared pin but not the task directory`, async (t) => {
    const { tmp, roots } = await storage(t);
    const dir = path.join(tmp, 'tasks', 'shared');
    const taskFile = await taskDir(dir);
    const pin = await oldPin(roots, 'shared', dir);
    const cancelled: Partial<Run> = {
      ...settled,
      status: 'cancelled',
      taskFile,
      park: {
        version: 1,
        operationId: 'park-op',
        previewId: 'park-preview',
        generation: 1,
        machine: 'macwork',
        slotId: 'slot-1',
        mode: 'release',
        phase: 'parked',
        prePauseStatus: 'blocked',
        prePauseCurrentStep: null,
        resourceManifest: { capturedAt: settled.completedAt, resources: [], capabilityLeases: [] },
        recoveryHandle: null,
        errors: [],
        residuals: { runner: 'stopped', resources: [] },
        createdAt: settled.completedAt,
        updatedAt: settled.completedAt,
        runId: 'parked',
      },
    };
    const updates = [cancelled, { ...settled, taskFile }];
    if (!parkedFirst) updates.reverse();
    const ids: string[] = [];
    for (const update of updates) ids.push((await runWith('SCAN-PARKED', update)).id);
    const turns: string[] = [];
    const planned = await runRetentionPass({ apply: false, roots }, deps);
    const applied = await runRetentionPass(
      { apply: true, roots },
      {
        ...deps,
        holdsSlot: async (run) => {
          if (ids.includes(run.id)) turns.push(run.id);
          return false;
        },
      },
    );
    assert.deepEqual(turns.slice(2), ids, 'the runs were weighed in the intended order');
    assert.deepEqual(planned.paths['task-dirs'], [dir]);
    for (const store of ['task-dirs', 'task-pins'] as const)
      assert.deepEqual(applied.paths[store], planned.paths[store], store);
    assert.ok(existsSync(pin), 'the park record keeps its pin');
  });

test('a pin another run still owns is rejected before its files are looked at', async (t) => {
  const { tmp, roots } = await storage(t);
  await runWith('SCAN-EMPTY', {
    ...settled,
    taskFile: path.join(tmp, 'tasks', 'missing', 'TASK.md'),
  });
  // Old pins of runs whose own turn comes later; the run above has nothing on disk.
  const pins: string[] = [];
  const owners: string[] = [];
  for (let i = 0; i < 3; i++) {
    const dir = path.join(tmp, 'tasks', `owned-${i}`);
    owners.push((await runWith('SCAN-OWNED', { ...settled, taskFile: await taskDir(dir) })).id);
    pins.push(await oldPin(roots, `owned-${i}`, dir));
  }
  // The plan asks about every slot first; the second question starts a run's own turn.
  const asked = new Set<string>();
  const started: string[] = [];
  const early: string[] = [];
  onLstat(t, (file) => {
    const owner = owners[pins.indexOf(file)];
    if (owner && started.length && !started.includes(owner)) early.push(file);
  });
  await runRetentionPass(
    { apply: true, roots },
    {
      ...deps,
      holdsSlot: async (run) => {
        if (asked.has(run.id)) started.push(run.id);
        asked.add(run.id);
        return false;
      },
    },
  );
  assert.ok(owners.every((id) => started.includes(id)));
  assert.deepEqual(early, []);
  assert.ok(pins.every((pin) => !existsSync(pin)));
});
