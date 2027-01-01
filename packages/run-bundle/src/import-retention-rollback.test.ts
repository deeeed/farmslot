import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { sha256Text } from './hashing.js';
import {
  DEFAULT_RUN_BUNDLE_RETENTION,
  importBundle,
  openRunBundleStore,
  packFarmrunDirectory,
  packTask,
  type PackTaskScrubber,
  writeBundleManifest,
} from './index.js';

const NOOP_SCRUBBER: PackTaskScrubber = {
  text: (content) => ({ text: content }),
  name: (name) => ({ text: name }),
};

function createSkillOnlyBundle(root: string): string {
  const taskDir = path.join(root, 'task');
  mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  writeFileSync(path.join(taskDir, 'TASK.md'), '# Task\n\n## Description\n\nTest.\n', 'utf8');
  writeFileSync(path.join(taskDir, 'CHECKLIST.md'), '- [x] Done\n', 'utf8');
  writeFileSync(
    path.join(taskDir, 'SIGNAL.json'),
    JSON.stringify({ status: 'complete', timestamp: '2026-12-01T12:00:00.000Z' }),
    'utf8',
  );
  writeFileSync(
    path.join(taskDir, 'inputs', 'handoff.json'),
    JSON.stringify({
      attemptId: 'attempt-retention-rollback-1',
      project: 'demo',
      repo: 'owner/demo',
      flow: 'dev',
      startedAt: '2026-12-01T11:00:00.000Z',
      task: { title: 'Retention and rollback fixture' },
    }),
    'utf8',
  );
  writeFileSync(path.join(taskDir, 'artifacts', 'pr-description.md'), '# PR\n', 'utf8');
  const outputPath = path.join(root, 'skill.farmrun');
  packTask({ taskDir, outputPath, scrubber: NOOP_SCRUBBER });
  return outputPath;
}

function recordChargedStoreBytes(storeRoot: string, bytes: number): void {
  const digest = 'a'.repeat(64);
  mkdirSync(path.join(storeRoot, 'sha256', digest), { recursive: true });
  mkdirSync(path.join(storeRoot, 'usage'), { recursive: true });
  writeFileSync(path.join(storeRoot, 'usage', `${digest}.json`), JSON.stringify({ bytes }), 'utf8');
}

test('importBundle honors configured run-bundle-retention.json maxStoreBytes above the 20 GiB default', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmrun-retention-policy-'));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  const bundlePath = createSkillOnlyBundle(root);
  const home = path.join(root, 'home');
  const farm = path.join(root, 'farm');
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(farm, '.runs'), { recursive: true });
  process.env.FARMSLOT_HOME = home;

  const store = await openRunBundleStore({
    runsDir: path.join(farm, '.runs'),
    home,
    create: true,
  });
  // Exceed the hardcoded 20 GiB default store cap without writing gigabytes to disk.
  const chargedBytes = DEFAULT_RUN_BUNDLE_RETENTION.maxStoreBytes + 1024 ** 3;
  recordChargedStoreBytes(store.root, chargedBytes);

  // Without run-bundle-retention.json, default 20 GiB cap rejects the import.
  await assert.rejects(
    importBundle({
      farmslotRoot: farm,
      bundlePath,
      mode: 'seed',
      retentionStore: store,
    }),
    /capacity exhausted/,
  );

  // Configure a higher 60 GiB cap in run-bundle-retention.json; import succeeds cleanly.
  writeFileSync(
    path.join(home, 'run-bundle-retention.json'),
    JSON.stringify({
      runBundleRetention: {
        maxStoreBytes: 60 * 1024 ** 3,
      },
    }),
    'utf8',
  );

  const result = await importBundle({
    farmslotRoot: farm,
    bundlePath,
    mode: 'seed',
    retentionStore: store,
  });
  assert.equal(result.importedRunIds.length, 1);
  assert.ok(
    existsSync(path.join(farm, '.sandbox', 'imported', 'tasks', result.importedRunIds[0]!)),
  );
});

test('importBundle rolls back restored task tree when materializeRunBundle fails', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmrun-rollback-'));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  const bundlePath = createSkillOnlyBundle(root);
  const home = path.join(root, 'home');
  const farm = path.join(root, 'farm');
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(farm, '.runs'), { recursive: true });
  process.env.FARMSLOT_HOME = home;

  const store = await openRunBundleStore({
    runsDir: path.join(farm, '.runs'),
    home,
    create: true,
  });
  recordChargedStoreBytes(store.root, DEFAULT_RUN_BUNDLE_RETENTION.maxStoreBytes + 1024 ** 3);

  await assert.rejects(
    importBundle({
      farmslotRoot: farm,
      bundlePath,
      mode: 'seed',
      retentionStore: store,
    }),
    /capacity exhausted/,
  );

  const importedTasksDir = path.join(farm, '.sandbox', 'imported', 'tasks');
  const remaining = existsSync(importedTasksDir) ? readdirSync(importedTasksDir) : [];
  assert.deepEqual(remaining, [], 'failed import must not leak .sandbox/imported/tasks/<id>');
});

test('concurrent ordinary imports targeting one task path serialize cleanly and reject symlink ancestors', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmrun-concurrent-symlink-'));
  const previousHome = process.env.FARMSLOT_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  const home = path.join(root, 'home');
  mkdirSync(home, { recursive: true });
  process.env.FARMSLOT_HOME = home;

  // Build an ordinary bundle whose taskRelativePath targets projects/demo/tasks/dev/t1/TASK.md
  const sourceRunId = '11111111-1111-4111-8111-111111111111';
  const stageDir = path.join(root, 'stage-ordinary');
  mkdirSync(path.join(stageDir, 'runs'), { recursive: true });
  mkdirSync(path.join(stageDir, 'tasks', sourceRunId), { recursive: true });
  const runContent = JSON.stringify({
    id: sourceRunId,
    familyId: sourceRunId,
    lane: 'production',
    flowType: 'dev',
    status: 'done',
    project: 'demo',
    slotId: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0 },
    createdAt: '2026-12-01T11:00:00.000Z',
    updatedAt: '2026-12-01T12:00:00.000Z',
  });
  const taskContent = '# Shared task\n';
  const runPath = `runs/${sourceRunId}.json`;
  const taskEntryPath = `tasks/${sourceRunId}/TASK.md`;
  writeFileSync(path.join(stageDir, runPath), runContent, 'utf8');
  writeFileSync(path.join(stageDir, taskEntryPath), taskContent, 'utf8');
  writeBundleManifest(
    stageDir,
    JSON.stringify({
      version: 1,
      profile: 'full',
      exportedAt: '2026-12-01T12:00:00.000Z',
      bundleId: '22222222-2222-4222-8222-222222222222',
      source: { farmslotRoot: '/source-farm', runIds: [sourceRunId] },
      remapPolicy: 'remap-ids',
      runs: [
        {
          originalRunId: sourceRunId,
          runPath,
          taskKey: sourceRunId,
          taskRelativePath: 'projects/demo/tasks/dev/t1/TASK.md',
        },
      ],
      entries: {
        [runPath]: {
          path: runPath,
          sha256: sha256Text(runContent),
          bytes: Buffer.byteLength(runContent),
        },
        [taskEntryPath]: {
          path: taskEntryPath,
          sha256: sha256Text(taskContent),
          bytes: Buffer.byteLength(taskContent),
        },
      },
    }),
  );
  const bundlePath = path.join(root, 'ordinary.farmrun');
  packFarmrunDirectory(stageDir, bundlePath);

  // 1. Concurrent imports into the same destination: one fails capacity, one succeeds with higher policy.
  const targetFarm = path.join(root, 'target-farm');
  mkdirSync(path.join(targetFarm, '.runs'), { recursive: true });
  const store = await openRunBundleStore({
    runsDir: path.join(targetFarm, '.runs'),
    home,
    create: true,
  });
  recordChargedStoreBytes(store.root, DEFAULT_RUN_BUNDLE_RETENTION.maxStoreBytes + 1024 ** 3);

  const [failing, succeeding] = await Promise.allSettled([
    importBundle({
      farmslotRoot: targetFarm,
      bundlePath,
      mode: 'seed',
      retentionStore: store,
      retentionPolicy: { ...DEFAULT_RUN_BUNDLE_RETENTION },
    }),
    importBundle({
      farmslotRoot: targetFarm,
      bundlePath,
      mode: 'seed',
      retentionStore: store,
      retentionPolicy: { ...DEFAULT_RUN_BUNDLE_RETENTION, maxStoreBytes: 60 * 1024 ** 3 },
    }),
  ]);
  assert.equal(failing.status, 'rejected');
  assert.equal(succeeding.status, 'fulfilled');
  const restoredTaskFile = path.join(
    targetFarm,
    'projects',
    'demo',
    'tasks',
    'dev',
    't1',
    'TASK.md',
  );
  assert.equal(readFileSync(restoredTaskFile, 'utf8'), '# Shared task\n');

  // 2. Symlinked ancestor under farmslotRoot is refused before writing outside the root.
  const symlinkFarm = path.join(root, 'symlink-farm');
  const outsideDir = path.join(root, 'outside');
  mkdirSync(path.join(symlinkFarm, '.runs'), { recursive: true });
  mkdirSync(path.join(symlinkFarm, 'projects', 'demo'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, path.join(symlinkFarm, 'projects', 'demo', 'tasks'));
  const symlinkStore = await openRunBundleStore({
    runsDir: path.join(symlinkFarm, '.runs'),
    home: path.join(root, 'symlink-home'),
    create: true,
  });
  await assert.rejects(
    importBundle({
      farmslotRoot: symlinkFarm,
      bundlePath,
      mode: 'seed',
      retentionStore: symlinkStore,
    }),
    /symbolic link/,
  );
  assert.deepEqual(readdirSync(outsideDir), [], 'symlinked destination must not receive any files');
});
