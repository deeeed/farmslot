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

import { withBundleLock } from './retained/locks.js';
import { STORE_LOCK } from './retained/types.js';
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
  const artifactContent = 'report\n';
  const taskEntryPath = `tasks/${sourceRunId}/TASK.md`;
  const artifactEntryPath = `tasks/${sourceRunId}/artifacts/report.md`;
  mkdirSync(path.join(stageDir, 'tasks', sourceRunId, 'artifacts'), { recursive: true });
  writeFileSync(path.join(stageDir, runPath), runContent, 'utf8');
  writeFileSync(path.join(stageDir, taskEntryPath), taskContent, 'utf8');
  writeFileSync(path.join(stageDir, artifactEntryPath), artifactContent, 'utf8');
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
        [artifactEntryPath]: {
          path: artifactEntryPath,
          sha256: sha256Text(artifactContent),
          bytes: Buffer.byteLength(artifactContent),
        },
      },
    }),
  );
  const bundlePath = path.join(root, 'ordinary.farmrun');
  packFarmrunDirectory(stageDir, bundlePath);

  // Build a mixed bundle (1 skill-only + 1 ordinary entry targeting the same projects/demo/tasks/dev/t1/TASK.md).
  const skillRunId = '33333333-3333-4333-8333-333333333333';
  const mixedStage = path.join(root, 'stage-mixed');
  mkdirSync(path.join(mixedStage, 'runs'), { recursive: true });
  mkdirSync(path.join(mixedStage, 'tasks', skillRunId), { recursive: true });
  mkdirSync(path.join(mixedStage, 'tasks', sourceRunId, 'artifacts'), { recursive: true });
  const skillRunContent = JSON.stringify({
    id: skillRunId,
    familyId: skillRunId,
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
  const skillRunPath = `runs/${skillRunId}.json`;
  const skillTaskPath = `tasks/${skillRunId}/TASK.md`;
  writeFileSync(path.join(mixedStage, skillRunPath), skillRunContent, 'utf8');
  writeFileSync(path.join(mixedStage, skillTaskPath), '# Skill task\n', 'utf8');
  writeFileSync(path.join(mixedStage, runPath), runContent, 'utf8');
  writeFileSync(path.join(mixedStage, taskEntryPath), taskContent, 'utf8');
  writeFileSync(path.join(mixedStage, artifactEntryPath), artifactContent, 'utf8');
  writeBundleManifest(
    mixedStage,
    JSON.stringify({
      version: 1,
      profile: 'full',
      exportedAt: '2026-12-01T12:00:00.000Z',
      bundleId: '44444444-4444-4444-8444-444444444444',
      source: { farmslotRoot: '/source-farm', runIds: [skillRunId, sourceRunId] },
      remapPolicy: 'remap-ids',
      runs: [
        {
          originalRunId: skillRunId,
          runPath: skillRunPath,
          taskKey: skillRunId,
          origin: {
            kind: 'skill-only',
            attemptId: 'mixed-attempt-1',
            repo: 'owner/demo',
            baseSha: null,
            headSha: null,
          },
        },
        {
          originalRunId: sourceRunId,
          runPath,
          taskKey: sourceRunId,
          taskRelativePath: 'projects/demo/tasks/dev/t1/TASK.md',
        },
      ],
      entries: {
        [skillRunPath]: {
          path: skillRunPath,
          sha256: sha256Text(skillRunContent),
          bytes: Buffer.byteLength(skillRunContent),
        },
        [skillTaskPath]: {
          path: skillTaskPath,
          sha256: sha256Text('# Skill task\n'),
          bytes: Buffer.byteLength('# Skill task\n'),
        },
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
        [artifactEntryPath]: {
          path: artifactEntryPath,
          sha256: sha256Text(artifactContent),
          bytes: Buffer.byteLength(artifactContent),
        },
      },
    }),
  );
  const mixedBundlePath = path.join(root, 'mixed.farmrun');
  packFarmrunDirectory(mixedStage, mixedBundlePath);

  // 1. Concurrent mixed-vs-ordinary imports targeting the same ordinary task path serialize cleanly.
  const targetFarm = path.join(root, 'target-farm');
  mkdirSync(path.join(targetFarm, '.runs'), { recursive: true });
  const store = await openRunBundleStore({
    runsDir: path.join(targetFarm, '.runs'),
    home,
    create: true,
  });
  recordChargedStoreBytes(store.root, DEFAULT_RUN_BUNDLE_RETENTION.maxStoreBytes + 1024 ** 3);

  const restoredTaskFile = path.join(
    targetFarm,
    'projects',
    'demo',
    'tasks',
    'dev',
    't1',
    'TASK.md',
  );
  const waitForFile = async (filePath: string, timeoutMs = 4_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(filePath)) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${filePath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  let mixedImport!: ReturnType<typeof importBundle>;
  let ordinaryImport!: ReturnType<typeof importBundle>;
  // Hold STORE_LOCK so mixed reliably creates and owns restoredTaskDir, then pauses inside
  // materializeRunBundle before ordinary starts. With mixed holding the task-tree restore lock,
  // ordinary waits until mixed fails and rolls back; without it, ordinary overlaps mixed's tree.
  await withBundleLock(store, STORE_LOCK, { label: 'mixed-vs-ordinary barrier' }, async () => {
    mixedImport = importBundle({
      farmslotRoot: targetFarm,
      bundlePath: mixedBundlePath,
      mode: 'seed',
      retentionStore: store,
      retentionPolicy: { ...DEFAULT_RUN_BUNDLE_RETENTION },
    });
    await waitForFile(restoredTaskFile);
    ordinaryImport = importBundle({
      farmslotRoot: targetFarm,
      bundlePath,
      mode: 'seed',
      retentionStore: store,
      retentionPolicy: { ...DEFAULT_RUN_BUNDLE_RETENTION, maxStoreBytes: 60 * 1024 ** 3 },
    });
    // Give ordinary time to unpack and reach the restore lock while mixed still owns the tree.
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  const [failingMixed, succeedingOrdinary] = await Promise.allSettled([
    mixedImport,
    ordinaryImport,
  ]);
  assert.equal(failingMixed.status, 'rejected');
  assert.match(String(failingMixed.reason), /capacity exhausted/);
  assert.equal(succeedingOrdinary.status, 'fulfilled');
  const importedRunId = succeedingOrdinary.value.importedRunIds[0]!;
  const importedRun = JSON.parse(
    readFileSync(path.join(targetFarm, '.runs', `${importedRunId}.json`), 'utf8'),
  ) as { taskFile?: string };
  assert.equal(importedRun.taskFile, restoredTaskFile);
  assert.equal(readFileSync(restoredTaskFile, 'utf8'), '# Shared task\n');
  assert.equal(
    readFileSync(path.join(path.dirname(restoredTaskFile), 'artifacts', 'report.md'), 'utf8'),
    'report\n',
  );

  // 1b. Same-bundle conflicting destinations (exact, case-only, and parent/child) are refused before copying, leaving pre-existing sentinel intact.
  const buildConflictBundle = (name: string, pathA: string, pathB: string): string => {
    const dir = path.join(root, `stage-${name}`);
    const idA = '55555555-5555-4555-8555-555555555551';
    const idB = '55555555-5555-4555-8555-555555555552';
    mkdirSync(path.join(dir, 'runs'), { recursive: true });
    mkdirSync(path.join(dir, 'tasks', idA), { recursive: true });
    mkdirSync(path.join(dir, 'tasks', idB), { recursive: true });
    const runA = JSON.stringify({
      id: idA,
      familyId: idA,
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
    const runB = JSON.stringify({
      id: idB,
      familyId: idB,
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
    const taskA = '# Version A\n';
    const taskB = '# Version B\n';
    const rA = `runs/${idA}.json`;
    const rB = `runs/${idB}.json`;
    const tA = `tasks/${idA}/TASK.md`;
    const tB = `tasks/${idB}/TASK.md`;
    writeFileSync(path.join(dir, rA), runA, 'utf8');
    writeFileSync(path.join(dir, rB), runB, 'utf8');
    writeFileSync(path.join(dir, tA), taskA, 'utf8');
    writeFileSync(path.join(dir, tB), taskB, 'utf8');
    writeBundleManifest(
      dir,
      JSON.stringify({
        version: 1,
        profile: 'full',
        exportedAt: '2026-12-01T12:00:00.000Z',
        bundleId: `66666666-6666-4666-8666-${name.slice(0, 12).padEnd(12, '0')}`,
        source: { farmslotRoot: '/source-farm', runIds: [idA, idB] },
        remapPolicy: 'remap-ids',
        runs: [
          { originalRunId: idA, runPath: rA, taskKey: idA, taskRelativePath: pathA },
          { originalRunId: idB, runPath: rB, taskKey: idB, taskRelativePath: pathB },
        ],
        entries: {
          [rA]: { path: rA, sha256: sha256Text(runA), bytes: Buffer.byteLength(runA) },
          [rB]: { path: rB, sha256: sha256Text(runB), bytes: Buffer.byteLength(runB) },
          [tA]: { path: tA, sha256: sha256Text(taskA), bytes: Buffer.byteLength(taskA) },
          [tB]: { path: tB, sha256: sha256Text(taskB), bytes: Buffer.byteLength(taskB) },
        },
      }),
    );
    const out = path.join(root, `${name}.farmrun`);
    packFarmrunDirectory(dir, out);
    return out;
  };
  const conflictFarm = path.join(root, 'conflict-farm');
  mkdirSync(path.join(conflictFarm, '.runs'), { recursive: true });
  const sentinelDir = path.join(conflictFarm, 'projects', 'demo', 'tasks', 'dev', 'case');
  mkdirSync(sentinelDir, { recursive: true });
  const sentinelFile = path.join(sentinelDir, 'TASK.md');
  writeFileSync(sentinelFile, '# Sentinel must survive\n', 'utf8');
  const conflictStore = await openRunBundleStore({
    runsDir: path.join(conflictFarm, '.runs'),
    home: path.join(root, 'conflict-home'),
    create: true,
  });
  for (const [name, pathA, pathB, pattern] of [
    [
      'exact',
      'projects/demo/tasks/dev/case/TASK.md',
      'projects/demo/tasks/dev/case/TASK.md',
      /conflicting task restore destinations/,
    ],
    [
      'caseonly',
      'projects/demo/tasks/dev/Case/TASK.md',
      'projects/demo/tasks/dev/case/TASK.md',
      /conflicting task restore destinations/,
    ],
    [
      'doubleslash',
      'projects/demo/tasks/dev//case/TASK.md',
      'projects/demo/tasks/dev/case/TASK.md',
      /conflicting task restore destinations/,
    ],
    [
      'parentchild',
      'projects/demo/tasks/dev/case/TASK.md',
      'projects/demo/tasks/dev/case/sub/TASK.md',
      /overlapping task restore directories/,
    ],
  ] as const) {
    const conflictBundle = buildConflictBundle(name, pathA, pathB);
    await assert.rejects(
      importBundle({
        farmslotRoot: conflictFarm,
        bundlePath: conflictBundle,
        mode: 'seed',
        retentionStore: conflictStore,
      }),
      pattern,
    );
    assert.equal(readFileSync(sentinelFile, 'utf8'), '# Sentinel must survive\n');
  }

  // 2. Symlinked ancestor above destDir is refused before writing outside the root.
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
  assert.deepEqual(readdirSync(outsideDir), [], 'symlinked ancestor must not receive any files');

  // 3. Symlinked child directory inside an existing destDir (e.g. artifacts/) is also refused.
  const childSymlinkFarm = path.join(root, 'child-symlink-farm');
  const childOutsideDir = path.join(root, 'child-outside');
  const existingTaskDir = path.join(childSymlinkFarm, 'projects', 'demo', 'tasks', 'dev', 't1');
  mkdirSync(path.join(childSymlinkFarm, '.runs'), { recursive: true });
  mkdirSync(existingTaskDir, { recursive: true });
  mkdirSync(childOutsideDir, { recursive: true });
  symlinkSync(childOutsideDir, path.join(existingTaskDir, 'artifacts'));
  const childStore = await openRunBundleStore({
    runsDir: path.join(childSymlinkFarm, '.runs'),
    home: path.join(root, 'child-symlink-home'),
    create: true,
  });
  await assert.rejects(
    importBundle({
      farmslotRoot: childSymlinkFarm,
      bundlePath,
      mode: 'seed',
      retentionStore: childStore,
    }),
    /symbolic link/,
  );
  assert.deepEqual(
    readdirSync(childOutsideDir),
    [],
    'symlinked child inside existing destDir must not receive any files',
  );
});
