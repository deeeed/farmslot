import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AddError, projectAdd } from './add.js';
import { slotCloneTarget } from './clone-progress.js';
import {
  cloneSlotRepos,
  MAX_PARALLEL_SLOT_CLONES,
  resolveCloneConcurrency,
  type SlotClone,
} from './parallel-clone.js';
import {
  assertDisjointSlots,
  bareRepo,
  installGitShim,
  peaks,
  readPoolAt,
  readStateAt,
  writePack,
  writeWorkspace,
} from './parallel-clone.test-support.js';

function blobless(repo: string, reposDir: string, slot: string): SlotClone {
  const repoPath = join(reposDir, slot);
  return {
    slotId: `m-${slot}`,
    repoPath,
    target: slotCloneTarget(`file://${repo}`, repoPath),
    label: 'repo cloned (blobless)',
  };
}

test('cloneConcurrency must be an integer >= 1', () => {
  const fail = (message: string) => new AddError(message);
  assert.equal(resolveCloneConcurrency(undefined, fail), MAX_PARALLEL_SLOT_CLONES);
  assert.equal(resolveCloneConcurrency(1, fail), 1);
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => resolveCloneConcurrency(bad, fail), AddError);
  }
});

test('slot clones run concurrently, never more than the cap, each verified', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { peakLog } = installGitShim(t, root);
  const reposDir = join(root, 'repos');
  const clones = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5'].map((slot) => blobless(repo, reposDir, slot));
  const verified: string[] = [];
  const infos: string[] = [];
  await cloneSlotRepos(clones, {
    stdio: 'inherit',
    info: (msg) => infos.push(msg),
    verify: (path) => verified.push(path),
    cloned: () => {},
  });
  const seen = peaks(peakLog);
  assert.equal(seen.length, 5);
  assert.ok(Math.max(...seen) > 1, `clones overlapped: ${seen.join(',')}`);
  assert.ok(Math.max(...seen) <= MAX_PARALLEL_SLOT_CLONES, `capped: ${seen.join(',')}`);
  assert.deepEqual([...verified].sort(), clones.map((c) => c.repoPath).sort());
  for (const clone of clones) assert.ok(existsSync(join(clone.repoPath, '.git')));
  // Concurrent clones announce themselves on their own lines, one per slot.
  assert.equal(infos.filter((msg) => /^slot m-a-\d: cloning repo into /.test(msg)).length, 5);

  // concurrency 1 keeps one clone at a time.
  rmSync(peakLog);
  const serial = ['b-1', 'b-2'].map((slot) => blobless(repo, reposDir, slot));
  await cloneSlotRepos(serial, {
    stdio: 'inherit',
    concurrency: 1,
    info: () => {},
    verify: () => {},
    cloned: () => {},
  });
  assert.deepEqual(peaks(peakLog), [1, 1]);
});

test('a failed clone lets the in-flight ones settle, removes only the dirs it created', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { active, failDir } = installGitShim(t, root);
  writeFileSync(join(failDir, 'a-2'), '');
  const reposDir = join(root, 'repos');
  // Slot 3's directory is the operator's: git refuses to clone into it, and it must survive.
  const operatorDir = join(reposDir, 'a-3');
  mkdirSync(operatorDir, { recursive: true });
  writeFileSync(join(operatorDir, 'notes.txt'), 'keep\n');
  const clones = [
    blobless(repo, reposDir, 'a-1'),
    blobless(repo, reposDir, 'a-2'),
    blobless(repo, reposDir, 'a-3'),
    blobless(repo, reposDir, 'a-4'),
  ];
  const cloned: string[] = [];
  await assert.rejects(
    cloneSlotRepos(clones, {
      stdio: [0, 2, 2],
      info: () => {},
      verify: () => {},
      cloned: (clone) => cloned.push(clone.slotId),
    }),
    (error: Error) => {
      assert.match(error.message, /m-a-2: git clone .* exited 1/);
      assert.match(error.message, /m-a-3: git clone .* exited 128/);
      assert.match(error.message, /not started: m-a-4$/);
      return true;
    },
  );
  // Every clone in flight had finished before the failure surfaced.
  assert.deepEqual(readdirSync(active), []);
  assert.deepEqual(cloned, ['m-a-1']);
  assert.ok(existsSync(join(reposDir, 'a-1', '.git')));
  assert.equal(existsSync(join(reposDir, 'a-2')), false);
  assert.equal(readFileSync(join(operatorDir, 'notes.txt'), 'utf-8'), 'keep\n');
  assert.equal(existsSync(join(reposDir, 'a-4')), false);
});

test('projectAdd clones slots concurrently, then registers them in slot order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-add-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { peakLog } = installGitShim(t, root);
  const ws = writeWorkspace(root);
  const pack = join(root, 'pack');
  writePack(pack, 'team', 'app', 4, repo);

  await assert.rejects(
    projectAdd(pack, ws, { step: () => {}, info: () => {} }, { cloneConcurrency: 0 }),
    /cloneConcurrency must be an integer >= 1, got 0/,
  );

  const steps: string[] = [];
  const result = await projectAdd(
    pack,
    ws,
    { step: (s) => steps.push(s.label), info: () => {} },
    { noSetup: true },
  );
  assert.deepEqual(result.failures, []);
  const seen = peaks(peakLog);
  assert.ok(Math.max(...seen) > 1 && Math.max(...seen) <= 3, `peaks ${seen.join(',')}`);
  // Registration and fixture sync follow slot order, whatever order the clones finished in.
  const order = steps.filter((label) => /^slot m-app-\d (registered|fixtures synced)$/.test(label));
  assert.deepEqual(order, [
    'slot m-app-1 registered',
    'slot m-app-1 fixtures synced',
    'slot m-app-2 registered',
    'slot m-app-2 fixtures synced',
    'slot m-app-3 registered',
    'slot m-app-3 fixtures synced',
    'slot m-app-4 registered',
    'slot m-app-4 fixtures synced',
  ]);
  const pool = readPoolAt(ws);
  assert.deepEqual(
    pool.slots.map((slot) => slot.id),
    ['m-app-1', 'm-app-2', 'm-app-3', 'm-app-4'],
  );
  const ports = pool.slots.map((slot) => Number(slot.resources?.['dev-server']?.port));
  assert.deepEqual(
    ports,
    [...ports].sort((a, b) => a - b),
  );
  assert.equal(new Set(ports).size, 4);
});

test('a failed slot clone fails its project, and a re-run reuses the finished clones', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-add-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const { failDir } = installGitShim(t, root);
  const ws = writeWorkspace(root);
  const pack = join(root, 'pack');
  writePack(pack, 'team', 'app', 3, repo);
  writeFileSync(join(failDir, 'app-2'), '');

  const failed = await projectAdd(pack, ws, { step: () => {}, info: () => {} }, { noSetup: true });
  assert.equal(failed.failures.length, 1);
  assert.match(failed.failures[0], /^app-farm: slot clone failed — m-app-2: git clone .* exited 1/);
  // No slot of the failed project registers; the pack is left for repair.
  assert.deepEqual(readPoolAt(ws).slots, []);
  assert.equal(readStateAt(ws).packs.team.hash, '');
  assert.ok(existsSync(join(ws.reposDir, 'app-1', '.git')));
  assert.equal(existsSync(join(ws.reposDir, 'app-2')), false);
  assert.ok(existsSync(join(ws.reposDir, 'app-3', '.git')));

  rmSync(join(failDir, 'app-2'));
  const infos: string[] = [];
  const repaired = await projectAdd(
    pack,
    ws,
    { step: () => {}, info: (msg) => infos.push(msg) },
    { noSetup: true },
  );
  assert.deepEqual(repaired.failures, []);
  assert.equal(repaired.action, 'repair');
  assert.ok(infos.includes(`repo exists: ${join(ws.reposDir, 'app-1')}`));
  assert.ok(infos.includes(`repo exists: ${join(ws.reposDir, 'app-3')}`));
  assert.deepEqual(
    readPoolAt(ws).slots.map((slot) => slot.id),
    ['m-app-1', 'm-app-2', 'm-app-3'],
  );
});

test('two concurrent projectAdd calls take turns and keep both packs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-pclone-turns-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = bareRepo(root);
  const ws = writeWorkspace(root);
  writePack(join(root, 'pack-a'), 'team-a', 'a', 1, repo);
  writePack(join(root, 'pack-b'), 'team-b', 'b', 1, repo);
  const waits: string[] = [];
  const progress = { step: () => {}, info: (msg: string) => waits.push(msg) };
  const results = await Promise.all([
    projectAdd(join(root, 'pack-a'), ws, progress, { noSetup: true }),
    projectAdd(join(root, 'pack-b'), ws, progress, { noSetup: true }),
  ]);
  assert.deepEqual(
    results.map((result) => result.failures),
    [[], []],
  );
  assert.equal(waits.filter((msg) => msg.startsWith('waiting for the lock: ')).length, 1);
  assert.deepEqual(Object.keys(readStateAt(ws).packs).sort(), ['team-a', 'team-b']);
  assertDisjointSlots(readPoolAt(ws), ['m-a-1', 'm-b-1']);
});
