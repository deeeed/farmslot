import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { unpackFarmrunArchive } from './archive.js';
import { exportRunsToBundle, importBundle, listBundle } from './index.js';
import { fixtureBundleStore, retainFixtureTask } from './retained.test-support.js';

function writeMinimalFarmslotRoot(root: string): void {
  writeFileSync(path.join(root, 'CLAUDE.md'), '# farmslot\n', 'utf-8');
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  writeFileSync(path.join(root, 'scripts', 'dev.sh'), '#!/bin/bash\n', 'utf-8');
  mkdirSync(path.join(root, 'services', 'gateway'), { recursive: true });
  writeFileSync(path.join(root, 'services', 'gateway', 'package.json'), '{}\n', 'utf-8');
}

function writeRun(root: string, run: Run, taskBody = '# Task'): void {
  const runsDir = path.join(root, '.runs');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(path.join(runsDir, `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`, 'utf-8');
  if (!run.taskFile) return;
  const taskDir = path.dirname(run.taskFile);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(run.taskFile, taskBody, 'utf-8');
}

test('export omits sensitive files from task trees', async () => {
  const sourceRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-export-src-'));
  const bundlePath = path.join(tmpdir(), `export-sec-${Date.now()}.farmrun`);
  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const taskFile = path.join(
    sourceRoot,
    'projects',
    'demo-farm',
    'tasks',
    'dev',
    'case-1',
    'TASK.md',
  );
  const run: Run = {
    id: runId,
    familyId: 'family-1',
    lane: 'comparison',
    variant: 'baseline',
    flowType: 'dev',
    mode: 'validation',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'EVAL-1',
    slotId: 'mac-1',
    branch: 'eval/baseline',
    completionPolicy: 'artifact-only',
    taskFile,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'claude', runner: 'claude' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeMinimalFarmslotRoot(sourceRoot);
  writeRun(sourceRoot, run);
  writeFileSync(path.join(path.dirname(taskFile), '.env'), 'SECRET=1\n', 'utf-8');

  try {
    await retainFixtureTask(sourceRoot, run);
    await exportRunsToBundle({
      farmslotRoot: sourceRoot,
      outputPath: bundlePath,
      profile: 'reference',
      positionalRunId: runId,
    });
    const manifest = listBundle(bundlePath);
    const taskEntries = Object.keys(manifest.entries).filter((key) => key.startsWith('tasks/'));
    assert.ok(taskEntries.some((key) => key.endsWith('/TASK.md')));
    assert.equal(
      taskEntries.some((key) => key.includes('.env')),
      false,
    );
  } finally {
    rmSync(sourceRoot, { recursive: true, force: true });
    rmSync(bundlePath, { force: true });
  }
});

test('export strips runner session archives and never packs session-archives/', async () => {
  const sourceRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-export-archive-'));
  const bundlePath = path.join(tmpdir(), `export-archive-${Date.now()}.farmrun`);
  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const taskFile = path.join(
    sourceRoot,
    'projects',
    'demo-farm',
    'tasks',
    'dev',
    'case-archive',
    'TASK.md',
  );
  const run: Run = {
    id: runId,
    familyId: 'family-1',
    lane: 'comparison',
    variant: 'baseline',
    flowType: 'dev',
    mode: 'validation',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'EVAL-1',
    slotId: 'mac-1',
    branch: 'eval/baseline',
    completionPolicy: 'artifact-only',
    taskFile,
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      model: 'claude',
      runner: 'claude',
      runnerSessionArchive: {
        status: 'captured',
        kind: 'jsonl',
        relativeDir: `session-archives/${runId}/dev`,
      },
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeMinimalFarmslotRoot(sourceRoot);
  writeRun(sourceRoot, run);
  const archiveDir = path.join(sourceRoot, '.runs', 'session-archives', runId, 'dev');
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(path.join(archiveDir, 'transcript.jsonl'), '{"type":"user"}\n', 'utf-8');

  const destRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-import-archive-'));
  writeMinimalFarmslotRoot(destRoot);
  try {
    await retainFixtureTask(sourceRoot, run);
    await exportRunsToBundle({
      farmslotRoot: sourceRoot,
      outputPath: bundlePath,
      profile: 'full',
      positionalRunId: runId,
    });
    const manifest = listBundle(bundlePath);
    assert.equal(
      Object.keys(manifest.entries).some((key) => key.includes('session-archives')),
      false,
    );
    const imported = await importBundle({
      farmslotRoot: destRoot,
      retentionStore: await fixtureBundleStore(destRoot),
      bundlePath,
      mode: 'reference-only',
    });
    const importedId = imported.importedRunIds[0];
    assert.ok(importedId);
    const importedRun = JSON.parse(
      readFileSync(path.join(destRoot, '.runs', `${importedId}.json`), 'utf-8'),
    ) as Run;
    assert.equal(importedRun.metrics.runnerSessionArchive, undefined);
    assert.equal(existsSync(path.join(destRoot, '.runs', 'session-archives')), false);
  } finally {
    rmSync(sourceRoot, { recursive: true, force: true });
    rmSync(destRoot, { recursive: true, force: true });
    rmSync(bundlePath, { force: true });
  }
});

test('export skips task trees outside farmslot root', async () => {
  const sourceRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-export-src2-'));
  const outsideRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-export-out-'));
  const bundlePath = path.join(tmpdir(), `export-outside-${Date.now()}.farmrun`);
  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const outsideTask = path.join(
    outsideRoot,
    'projects',
    'demo-farm',
    'tasks',
    'dev',
    'outside',
    'TASK.md',
  );
  const run: Run = {
    id: runId,
    familyId: 'family-1',
    lane: 'comparison',
    variant: 'baseline',
    flowType: 'dev',
    mode: 'validation',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'EVAL-1',
    slotId: 'mac-1',
    branch: 'eval/baseline',
    completionPolicy: 'artifact-only',
    taskFile: outsideTask,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'claude', runner: 'claude' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeMinimalFarmslotRoot(sourceRoot);
  mkdirSync(path.dirname(outsideTask), { recursive: true });
  writeFileSync(outsideTask, '# outside\n', 'utf-8');
  writeRun(sourceRoot, run, '# outside\n');

  try {
    await exportRunsToBundle({
      farmslotRoot: sourceRoot,
      outputPath: bundlePath,
      profile: 'reference',
      positionalRunId: runId,
    });
    const manifest = listBundle(bundlePath);
    assert.equal(manifest.runs[0]?.taskKey, undefined);
    assert.ok(manifest.missingData?.some((item) => item.startsWith('retention-missing:')));
    assert.equal(
      Object.keys(manifest.entries).some((key) => key.startsWith('tasks/')),
      false,
    );
  } finally {
    rmSync(sourceRoot, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
    rmSync(bundlePath, { force: true });
  }
});

// A record archived before launch commands were redacted is read straight from disk on export.
test('export redacts a URL password left in an archived run command', async () => {
  const sourceRoot = mkdtempSync(path.join(tmpdir(), 'farmrun-export-archived-'));
  const bundlePath = path.join(tmpdir(), `export-archived-${Date.now()}.farmrun`);
  const runId = 'abababab-bbbb-cccc-dddd-eeeeeeeeeeee';
  const taskFile = path.join(sourceRoot, 'projects', 'demo-farm', 'tasks', 'dev', 'c2', 'TASK.md');
  // The pool writes an apostrophe in a single-quoted value as '\\''.
  const password = `Fixture'\\''s-Pass-42`;
  const run: Run = {
    id: runId,
    familyId: 'family-2',
    lane: 'comparison',
    flowType: 'dev',
    mode: 'validation',
    status: 'done',
    project: 'demo-farm',
    ticketOrPr: 'EVAL-2',
    slotId: 'mac-1',
    branch: 'eval/archived',
    taskFile,
    steps: [
      {
        name: 'dispatch',
        status: 'done',
        outputs: {
          launchCommand: `export DATABASE_URL='postgres://app:${password}@db/app'; claude`,
        },
      },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'claude', runner: 'claude' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeMinimalFarmslotRoot(sourceRoot);
  const liveRecord = path.join(sourceRoot, '.runs', `${runId}.json`);
  const archiveDir = path.join(sourceRoot, '.runs', 'archive');
  const archivedRecord = path.join(archiveDir, `${runId}.json`);
  mkdirSync(path.dirname(taskFile), { recursive: true });
  writeFileSync(taskFile, '# Task', 'utf-8');
  let unpacked = '';
  try {
    // Retention writes a live record; archive it so the exporter can only read the archive.
    await retainFixtureTask(sourceRoot, run);
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(archivedRecord, readFileSync(liveRecord));
    rmSync(liveRecord);
    assert.equal(existsSync(liveRecord), false);
    const archivedBytes = readFileSync(archivedRecord);
    assert.ok(archivedBytes.toString('utf-8').includes('s-Pass-42'));
    await exportRunsToBundle({
      farmslotRoot: sourceRoot,
      outputPath: bundlePath,
      profile: 'reference',
      positionalRunId: runId,
    });
    unpacked = unpackFarmrunArchive(bundlePath);
    const exported = readFileSync(path.join(unpacked, 'runs', `${runId}.json`), 'utf-8');
    // JSON escapes the backslash, so look for the password's unquoted tail.
    assert.ok(!exported.includes('s-Pass-42'), 'the archived password reached the bundle');
    assert.match(exported, /postgres:\/\/app:\[REDACTED\]@db\/app/);
    // The archived record on disk is left as it was.
    assert.deepEqual(readFileSync(archivedRecord), archivedBytes);
    assert.equal(existsSync(liveRecord), false);
  } finally {
    rmSync(sourceRoot, { recursive: true, force: true });
    rmSync(bundlePath, { force: true });
    if (unpacked) rmSync(path.dirname(unpacked), { recursive: true, force: true });
  }
});
