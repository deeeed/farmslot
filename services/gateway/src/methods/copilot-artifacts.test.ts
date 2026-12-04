import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CopilotArtifactsStore } from '../copilot-runtime/artifacts-store.js';
import {
  CopilotRuntimeController,
  setCopilotRuntimeForTests,
} from '../copilot-runtime/controller.js';
import { CopilotRuntimeStore } from '../copilot-runtime/session-store.js';
import { captureRunOutput } from '../run-completion/output.js';
import { createRun, deleteRun, updateRun } from '../runs/store.js';

import {
  copilotArtifactsGet,
  copilotArtifactsList,
  copilotArtifactsRegister,
} from './copilot-runtime.js';

test('copilot.artifacts.* methods delegate to controller and auto-link completed run HTML reports from output capture', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-copilot-artifacts-methods-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowedDir = path.join(root, 'allowed');
  const taskDir = path.join(root, 'task-run-html');
  const artifactsDir = path.join(taskDir, 'artifacts');
  await mkdir(allowedDir, { recursive: true });
  await mkdir(artifactsDir, { recursive: true });

  const localHtml = path.join(allowedDir, 'viewer.html');
  await writeFile(
    localHtml,
    '<!DOCTYPE html><html><head><title>Local Board</title></head><body><h1>Board</h1></body></html>',
    'utf8',
  );
  const runReportHtml =
    '<!DOCTYPE html><html><head><title>QA Run Comparison</title></head><body><main>All green</main></body></html>';
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, '# Task\n', 'utf8');
  await writeFile(path.join(artifactsDir, 'report.html'), runReportHtml, 'utf8');

  const runtimeStore = new CopilotRuntimeStore(root);
  const artifactsStore = new CopilotArtifactsStore({
    dir: runtimeStore.dir,
    allowlistedRoots: () => [allowedDir],
    checkoutDir: () => allowedDir,
  });
  const controller = new CopilotRuntimeController({
    store: runtimeStore,
    artifactsStore,
    checkout: allowedDir,
    hygieneCheckIntervalMs: 0,
  });
  setCopilotRuntimeForTests(controller);
  t.after(async () => {
    setCopilotRuntimeForTests(null);
    await controller.dispose();
  });

  let authorized = 0;
  const registered = await copilotArtifactsRegister(
    { filePath: localHtml, summary: 'Operator generated viewer' },
    () => {
      authorized += 1;
    },
  );
  assert.equal(authorized, 1);
  assert.equal(registered.created, true);
  assert.equal(registered.artifact.title, 'Local Board');

  const listed = await copilotArtifactsList();
  assert.equal(listed.artifacts.length, 1);
  const loaded = await copilotArtifactsGet({ id: registered.artifact.id });
  assert.match(loaded.artifact.html, /<h1>Board<\/h1>/);

  // Create a run with artifacts/report.html and run captureRunOutput(..., workerFinished=true).
  const run = createRun({
    flowType: 'dev',
    project: 'farmslot',
    ticketOrPr: 'QA-HTML-1',
    taskFile,
    runner: 'codex',
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done' });
    await deleteRun(run.id);
  });

  await captureRunOutput(run.id, false, true);

  const afterCapture = await copilotArtifactsList();
  const linked = afterCapture.artifacts.find((item) => item.runId === run.id);
  assert.ok(linked, 'expected completed run HTML report to be auto-linked into recent artifacts');
  assert.equal(linked.kind, 'html');
  assert.equal(linked.sourceKind, 'run-report');
  assert.equal(linked.reportPath, 'artifacts/report.html');
  assert.ok(linked.bundleDigest && linked.bundleDigest.length === 64);

  // Reading the auto-linked run report loads the retained bundle content via retained-artifacts.ts.
  const fetchedReport = await copilotArtifactsGet({ id: linked.id });
  assert.equal(fetchedReport.artifact.html, runReportHtml);
});
