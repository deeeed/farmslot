import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_RUN_BUNDLE_RETENTION,
  importBundle,
  openRunBundleStore,
  packTask,
  type PackTaskScrubber,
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
