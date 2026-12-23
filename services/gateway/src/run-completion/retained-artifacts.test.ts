import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { readRecordedEvidencePackage } from '@farmslot/adapter-sdk';
import {
  createEvidenceReviewModel,
  readEvidenceReviewReport,
} from '@farmslot/adapter-sdk/evidence';
import { type ArtifactRef, validateArtifactManifestDocument } from '@farmslot/protocol';
import { openRunBundleStore } from '@farmslot/run-bundle';

import '../runtime/mock-pty.test-support.js';

const root = await mkdtemp(path.join(tmpdir(), 'gateway-retained-artifacts-'));
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_RUN_ARCHIVE_ROOT = path.join(root, 'home/run-archive');
await openRunBundleStore({
  runsDir: process.env.FARMSLOT_RUNS_DIR,
  home: process.env.FARMSLOT_HOME,
  create: true,
});
after(() => rm(root, { recursive: true, force: true }));

const {
  archiveRun,
  createRun,
  getRun,
  getRunWithArchived,
  persistRunNow,
  updateRun,
  withTaskAdmission,
} = await import('../runs/store.js');
const { captureRunOutput, acknowledgeRunOutput, retainFinalRunArtifacts } =
  await import('./output.js');
const {
  acquisitionTaskDirToken,
  retainedRecipeRunGroups,
  retainedRunBundleRef,
  retainedRunTaskDirectory,
  retainRunArtifacts,
  readRetainedRunText,
  withTaskDirWrite,
} = await import('./retained-artifacts.js');
const { bindHeldResult } = await import('../run-engine/promotion-hold.js');
const { retainRunFixture } = await import('../run-engine/test-fixtures.js');
const { makeRun } = await import('./test-fixtures.js');
const { runRecipeRunsForRun } = await import('../methods/run/context.js');
const { serveRunArtifact } = await import('../methods/filesystem.js');

async function fixture() {
  const run = createRun({
    flowType: 'dev',
    project: 'example',
    ticketOrPr: 'RETAINED',
    completionPolicy: 'artifact-only',
    mode: 'validation',
  });
  const taskDir = path.join(root, run.id);
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  const body = '<h1>Snapshot report</h1>';
  await writeFile(path.join(taskDir, 'artifacts/report.html'), body);
  updateRun(run.id, { taskFile: path.join(taskDir, 'TASK.md'), status: 'completing' });
  return { runId: run.id, taskDir, body };
}

test('capture, RPC metadata and HTTP ranges read one pinned bundle after the task is removed', async (t) => {
  const f = await fixture();
  await captureRunOutput(f.runId, false, true);
  const captured = getRun(f.runId)!;
  const ref = captured.output?.artifactBundle;
  assert.ok(ref);
  assert.equal(
    captured.output?.artifactManifest.find((file) => file.path === 'artifacts/report.html')?.sha256,
    createHash('sha256').update(f.body).digest('hex'),
  );
  await rm(f.taskDir, { recursive: true });
  const result = await runRecipeRunsForRun({ runId: f.runId, includeRecordedEvidence: true });
  assert.ok(result.recordedEvidence?.report);
  const model = createEvidenceReviewModel({ report: result.recordedEvidence.report });
  const server = createServer((request, response) => {
    void serveRunArtifact(request, response);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/api/run-artifact?runId=${f.runId}&path=artifacts%2Freport.html&bundleDigest=${ref.bundleDigest}`;
  const report = await readEvidenceReviewReport(model, async () => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-farmslot-bundle-digest'), ref.bundleDigest);
    return new Uint8Array(await response.arrayBuffer());
  });
  assert.equal(report.body, f.body);
  const range = await fetch(url, { headers: { Range: 'bytes=0-3' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '<h1>');
  const retry = await retainRunArtifacts(f.runId);
  assert.deepEqual(retry.ref, ref);
  assert.deepEqual(retry.missingData, []);
});

test('a held result is bound to a report whose retained bytes still match', async () => {
  const f = await fixture();
  await captureRunOutput(f.runId, false, true);
  const run = getRun(f.runId)!;
  const candidate = {
    slotId: 'slot',
    branch: 'trial',
    baseSha: 'base',
    headSha: 'head',
    ref: 'refs/farmslot/parked/slot/run/head',
    commitCount: 1,
  };
  const held = await bindHeldResult(run, candidate);
  assert.equal(held?.output.bundleDigest, run.output?.artifactBundle?.bundleDigest);
  // The same size, so only reading the bytes shows the damage.
  const stored = path.join(await retainedRunTaskDirectory(run), 'artifacts/report.html');
  await chmod(stored, 0o600);
  await writeFile(stored, 'x'.repeat(f.body.length));
  await assert.rejects(bindHeldResult(run, candidate), /its report cannot be read back/);
});

test('mark-reviewed is metadata-only and verifies the captured report despite mirror mutation', async () => {
  const f = await fixture();
  await captureRunOutput(f.runId, false, true);
  const run = getRun(f.runId)!;
  const decision = run.decisions.find((decision) => decision.payload?.kind === 'output-review');
  assert.ok(decision);
  const before = structuredClone(run.output?.artifactBundle);
  await writeFile(path.join(f.taskDir, 'artifacts/report.html'), 'later slot bytes');
  await acknowledgeRunOutput(f.runId, decision.id);
  assert.deepEqual(getRun(f.runId)?.output?.artifactBundle, before);
  assert.equal(
    getRun(f.runId)?.decisions.find(({ id }) => id === decision.id)?.resolvedAction,
    'mark-reviewed',
  );
});

test('a generation change during acquisition cannot replace the committed snapshot', async () => {
  const f = await fixture();
  await captureRunOutput(f.runId, false, true);
  const run = getRun(f.runId)!;
  const prior = structuredClone(run.output?.artifactBundle);
  await writeFile(path.join(f.taskDir, 'artifacts/report.html'), 'new generation report');
  const capture = captureRunOutput(f.runId, false, true);
  updateRun(f.runId, {
    engineState: { ...run.engineState, generation: (run.engineState?.generation ?? 0) + 1 },
  });
  await assert.rejects(capture, /attempt changed/);
  assert.deepEqual(getRun(f.runId)?.output?.artifactBundle, prior);
});

test('unretained artifact discovery refuses without any live slot fallback', async () => {
  const f = await fixture();
  updateRun(f.runId, { slotId: 'unavailable-proof-slot', status: 'done' });
  await assert.rejects(runRecipeRunsForRun({ runId: f.runId }), {
    code: 'RUN_ARTIFACTS_NOT_RETAINED',
    message: 'Run artifacts are not retained.',
    userAction: `farmslot runs bundle retain ${f.runId}`,
  });
  assert.equal(await readFile(path.join(f.taskDir, 'artifacts/report.html'), 'utf8'), f.body);
});

test('a failed capture explains the refusal only while nothing is retained', async () => {
  const f = await fixture();
  updateRun(f.runId, {
    slotId: 'unavailable-proof-slot',
    status: 'done',
    output: {
      workerFinished: true,
      capturedAt: new Date().toISOString(),
      artifactManifest: [],
      manifestDigest: '',
      captureError: 'Storage unavailable: /Volumes/c910ssd is not mounted.',
    },
  });
  await assert.rejects(runRecipeRunsForRun({ runId: f.runId }), {
    code: 'RUN_ARTIFACTS_NOT_RETAINED',
    message:
      'Run artifacts are not retained: Storage unavailable: /Volumes/c910ssd is not mounted.',
  });
  // A run that retained a bundle and then failed a refresh keeps the bundle, so a
  // lookup for a digest that bundle no longer has is not the capture failure.
  updateRun(f.runId, {
    artifactBundle: {
      storeId: 'local',
      bundleDigest: 'sha256:retained',
      taskKey: f.runId,
      manifestDigest: 'sha256:manifest',
    },
  });
  assert.throws(() => retainedRunBundleRef(getRun(f.runId)!, undefined, 'sha256:absent'), {
    code: 'RUN_ARTIFACTS_NOT_RETAINED',
    message: 'Run artifacts are not retained.',
  });
});

test('a run still working has no evidence to judge yet, not an evidence error', async () => {
  const f = await fixture();
  updateRun(f.runId, { slotId: 'unavailable-proof-slot', status: 'monitoring' });
  const result = await runRecipeRunsForRun({ runId: f.runId, includeRecordedEvidence: true });
  assert.deepEqual(result.recipeRuns, []);
  assert.deepEqual(result.recordedEvidence?.errors, []);
  assert.equal(result.recordedEvidence?.failureCode, undefined);
});

test(
  'repeated metadata, stills, ranges and aborted responses release bundle file handles',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture();
    await writeFile(path.join(f.taskDir, 'artifacts/still.png'), Buffer.alloc(128 * 1024, 7));
    await writeFile(
      path.join(f.taskDir, 'artifacts/recording.mp4'),
      Buffer.alloc(4 * 1024 * 1024, 9),
    );
    await captureRunOutput(f.runId, false, true);
    await rm(f.taskDir, { recursive: true });
    const server = createServer((request, response) => {
      void serveRunArtifact(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = (file: string) =>
      `http://127.0.0.1:${address.port}/api/run-artifact?runId=${f.runId}&path=artifacts/${file}`;
    const read = async (file: string, range?: string) => {
      const response = await fetch(url(file), { headers: range ? { Range: range } : {} });
      await response.arrayBuffer();
      return response.status;
    };
    try {
      await read('still.png'); // Warm persistent client sockets before counting.
      await read('report.html');
      const baseline = (await readdir('/dev/fd')).length;
      // Eight cycles still expose a per-cycle leak above the four-handle tolerance.
      const iterations = 8;
      for (let i = 0; i < iterations; i += 1) {
        await runRecipeRunsForRun({ runId: f.runId, includeRecordedEvidence: true });
        assert.equal(await read('report.html'), 200);
        assert.equal(await read('still.png'), 200);
        assert.equal(await read('recording.mp4', 'bytes=32-127'), 206);
        assert.equal(await read('recording.mp4', 'bytes=99999999-'), 416);
        const controller = new AbortController();
        const response = await fetch(url('recording.mp4'), { signal: controller.signal });
        controller.abort();
        await assert.rejects(response.arrayBuffer(), { name: 'AbortError' });
        const earlyAbort = new AbortController();
        server.once('request', () => earlyAbort.abort());
        await assert.rejects(fetch(url('recording.mp4'), { signal: earlyAbort.signal }), {
          name: 'AbortError',
        });
      }
      // Response-close cleanup is asynchronous. Poll it without depending on garbage collection.
      const deadline = Date.now() + 1000;
      let remaining = (await readdir('/dev/fd')).length;
      while (remaining > baseline + 4 && Date.now() < deadline) {
        await delay(5);
        remaining = (await readdir('/dev/fd')).length;
      }
      t.diagnostic(
        JSON.stringify({
          iterations,
          httpRequests: iterations * 6,
          metadataRequests: iterations,
          baselineFDs: baseline,
          finalFDs: remaining,
        }),
      );
      assert.ok(remaining <= baseline + 4, `File handles grew from ${baseline} to ${remaining}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

test('historical report discovery keeps the decision bundle after a successor capture', async () => {
  const f = await fixture();
  await mkdir(path.join(f.taskDir, 'inputs'), { recursive: true });
  await writeFile(path.join(f.taskDir, 'inputs/diff.txt'), 'frozen review input');
  await captureRunOutput(f.runId, false, true);
  const original = getRun(f.runId)!;
  const decision = original.decisions.find(({ payload }) => payload?.kind === 'output-review');
  const ref = original.output?.artifactBundle;
  assert.ok(decision && ref);
  await writeFile(path.join(f.taskDir, 'artifacts/report.html'), 'successor report');
  await writeFile(path.join(f.taskDir, 'inputs/diff.txt'), 'successor review input');
  await captureRunOutput(f.runId, false, true);
  const current = getRun(f.runId)!;
  assert.notEqual(current.output?.artifactBundle?.bundleDigest, ref.bundleDigest);
  const view = await runRecipeRunsForRun({
    runId: f.runId,
    decisionId: decision.id,
    includeRecordedEvidence: true,
  });
  assert.deepEqual(view.recordedEvidence?.report?.artifactBundle, ref);
  assert.equal(
    view.recordedEvidence?.report?.artifactManifest.find(
      ({ path }) => path === 'artifacts/report.html',
    )?.sha256,
    createHash('sha256').update(f.body).digest('hex'),
  );
  assert.equal(await readRetainedRunText(current, 'artifacts/report.html', ref), f.body);
  assert.equal(await readRetainedRunText(current, 'inputs/diff.txt', ref), 'frozen review input');
});

test('publication selection and inventory come from the same capture after source removal', async () => {
  const f = await fixture();
  updateRun(f.runId, { recordedEvidenceContractVersion: 0 });
  await writeFile(path.join(f.taskDir, 'artifacts/after.png'), 'retained image');
  await writeFile(
    path.join(f.taskDir, 'artifacts/evidence-manifest.json'),
    JSON.stringify({
      version: 1,
      preferred_mode: 'screenshots',
      standalone: [{ label: 'Result', file: 'after.png' }],
    }),
  );
  await captureRunOutput(f.runId, false, true);
  await rm(f.taskDir, { recursive: true });
  const { readCurrentPackageEvidence } = await import('./package-evidence-manifest.js');
  const evidence = await readCurrentPackageEvidence(getRun(f.runId)!);
  assert.equal(evidence.manifest?.standalone?.[0]?.file, 'after.png');
  assert.ok(
    evidence.inventory.some(
      (entry) =>
        entry.path === 'artifacts/after.png' &&
        entry.sha256 === createHash('sha256').update('retained image').digest('hex'),
    ),
  );
});

test('retained capacity refusal records a failed lifecycle step without dispatching work', async (t) => {
  const policy = path.join(root, 'home/run-bundle-retention.json');
  t.after(() => rm(policy, { force: true }));
  await writeFile(
    policy,
    JSON.stringify({
      runBundleRetention: {
        maxBundleBytes: 1,
        maxStoreBytes: 2,
        metadataReserveBytes: 1,
        mediaRetentionDays: 30,
      },
    }),
  );
  const run = createRun({
    flowType: 'dev',
    project: 'example',
    ticketOrPr: 'CAPACITY',
    mode: 'validation',
  });
  t.after(async () => {
    const { deleteTestRunIfPresent } = await import('../run-engine/test-fixtures.js');
    await deleteTestRunIfPresent(run.id);
  });
  const { startRun } = await import('../run-engine/orchestrator.js');
  await startRun(run.id);
  const refused = getRun(run.id)!;
  assert.equal(refused.status, 'failed');
  assert.match(refused.error ?? '', /retained report metadata capacity is exhausted/i);
  assert.equal(refused.steps[0]?.status, 'failed');
  assert.equal(refused.slotId, null);
});

test('a capacity failure preserves source evidence without publishing incomplete output', async (t) => {
  const f = await fixture();
  const { farmslotRoot } = await import('../projects/repo-root.js');
  const taskDir = path.join(farmslotRoot(), '.sandbox/retained-capacity/tasks', f.runId);
  const policy = path.join(root, 'home/run-bundle-retention.json');
  t.after(async () => {
    await rm(taskDir, { recursive: true, force: true });
    await rm(policy, { force: true });
  });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'artifacts/report.html'), f.body);
  const video = Buffer.alloc(1024 * 1024, 3);
  await writeFile(path.join(taskDir, 'artifacts/capture.mp4'), video);
  await writeFile(
    policy,
    JSON.stringify({
      runBundleRetention: {
        maxBundleBytes: 512 * 1024,
        maxStoreBytes: 100 * 1024 * 1024,
        metadataReserveBytes: 1024 * 1024,
        mediaRetentionDays: 30,
      },
    }),
  );
  updateRun(f.runId, { taskFile: path.join(taskDir, 'TASK.md') });
  await assert.rejects(captureRunOutput(f.runId, false, true), /Cannot retain media-capacity/);
  assert.equal(getRun(f.runId)?.output, undefined);
  assert.equal(await readFile(path.join(taskDir, 'artifacts/report.html'), 'utf8'), f.body);
  assert.deepEqual(await readFile(path.join(taskDir, 'artifacts/capture.mp4')), video);
});

test('capture retains declared hidden package JSON after the source task is removed', async () => {
  const f = await fixture();
  const packagePath = 'artifacts/recipe-runs/attempt-final';
  const indexedPath = '.agent/recipes/observation-id/observations.json';
  const observations = JSON.stringify({ observations: [{ id: 'icons', status: 'pass' }] });
  const manifest = { version: 1, artifacts: [{ path: indexedPath, type: 'json' }] };
  const directory = path.join(f.taskDir, packagePath);
  await mkdir(path.dirname(path.join(directory, indexedPath)), { recursive: true });
  await writeFile(path.join(directory, indexedPath), observations);
  await writeFile(path.join(directory, 'artifact-manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(directory, '.agent/unselected-secret.json'), 'not indexed');
  await captureRunOutput(f.runId, false, true);
  const output = getRun(f.runId)!.output!;
  const ref = output.artifactManifest.find((file) => file.path === `${packagePath}/${indexedPath}`);
  assert.equal(ref?.sha256, createHash('sha256').update(observations).digest('hex'));
  assert.equal(
    output.artifactManifest.some((file) => file.path.endsWith('unselected-secret.json')),
    false,
  );
  await rm(f.taskDir, { recursive: true });
  assert.equal(
    await readRetainedRunText(getRun(f.runId)!, `${packagePath}/${indexedPath}`),
    observations,
  );
  const { retainedRunTaskDirectory } = await import('./retained-artifacts.js');
  const retained = await retainedRunTaskDirectory(getRun(f.runId)!);
  const { input } = await readRecordedEvidencePackage(path.join(retained, packagePath));
  assert.equal(
    validateArtifactManifestDocument(input.manifest, { artifactPaths: input.artifactPaths }).status,
    'valid',
  );
});

test('housekeeping archives a bundle no run references and the farm is warned before the cap', async (t) => {
  const { archiveRunArtifactHousekeeping, runBundleNearCapacity, warnRunBundleCapacity } =
    await import('./retained-artifacts.js');
  const { getRecentEvents } = await import('../chat/copilot-observer.js');
  assert.equal(runBundleNearCapacity(69, { maxStoreBytes: 100 }), false);
  assert.equal(runBundleNearCapacity(70, { maxStoreBytes: 100 }), true);

  const archive = path.join(root, 'home/run-archive');
  await mkdir(archive, { recursive: true });
  const store = await openRunBundleStore({
    runsDir: process.env.FARMSLOT_RUNS_DIR!,
    home: process.env.FARMSLOT_HOME!,
  });
  // A superseded capture no run references moves to the archive; nothing is deleted.
  const orphan = path.join(store.root, 'sha256', 'f'.repeat(64));
  await mkdir(orphan, { recursive: true });
  await writeFile(path.join(orphan, 'payload.bin'), 'superseded capture');
  await archiveRunArtifactHousekeeping();
  await assert.rejects(readdir(orphan), { code: 'ENOENT' });
  const archived = await readdir(archive, { recursive: true });
  assert.ok(archived.some((entry) => entry.endsWith('payload.bin')));

  const policy = path.join(root, 'home/run-bundle-retention.json');
  t.after(() => rm(policy, { force: true }));
  await writeFile(
    policy,
    JSON.stringify({
      runBundleRetention: {
        maxBundleBytes: 1,
        maxStoreBytes: 2,
        metadataReserveBytes: 1,
        mediaRetentionDays: 30,
      },
    }),
  );
  await warnRunBundleCapacity();
  assert.ok(
    getRecentEvents().some(
      (event) => event.type === 'run-bundle.capacity' && event.severity === 'warn',
    ),
  );
});

test('a task dir settles only once its runs have ended and been quiet, and a run update unsettles it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const taskDir = (name: string) => path.join(root, 'projects/example/tasks/qa', name);
  const live = createRun({
    flowType: 'dev',
    project: 'example',
    ticketOrPr: 'LIVE',
    completionPolicy: 'artifact-only',
    mode: 'validation',
  });
  updateRun(live.id, { taskFile: path.join(taskDir('live'), 'TASK.md'), status: 'monitoring' });
  const ended = createRun({
    flowType: 'dev',
    project: 'example',
    ticketOrPr: 'ENDED',
    completionPolicy: 'artifact-only',
    mode: 'validation',
  });
  updateRun(ended.id, { taskFile: path.join(taskDir('ended'), 'TASK.md'), status: 'done' });
  const endedAt = getRun(ended.id)!.updatedAt;
  const quiet = Date.parse(endedAt) + 15 * 60_000;
  const classify = await acquisitionTaskDirToken(quiet);
  assert.equal(classify(taskDir('live')), undefined, 'a run that has not ended keeps its dir live');
  assert.equal(classify(taskDir('ended')), `${ended.id}@${endedAt}`);
  assert.equal(classify(taskDir('deleted-run')), 'unowned');
  assert.equal(
    (await acquisitionTaskDirToken(quiet - 1))(taskDir('ended')),
    undefined,
    'a run that just ended may still write its dir',
  );
  await withTaskAdmission(path.join(taskDir('ended'), 'TASK.md'), async () => {
    assert.equal((await acquisitionTaskDirToken(quiet))(taskDir('ended')), undefined);
  });
  t.mock.timers.tick(2);
  updateRun(ended.id, { ticketOrPr: 'ENDED-GRADED' });
  const updatedAt = getRun(ended.id)!.updatedAt;
  assert.notEqual(updatedAt, endedAt);
  assert.equal(
    (await acquisitionTaskDirToken(Date.parse(updatedAt) + 15 * 60_000))(taskDir('ended')),
    `${ended.id}@${updatedAt}`,
  );
  // Settle the background run writes before the temp root is removed.
  for (const run of [live, ended]) await persistRunNow(getRun(run.id)!);
});

test('a dir stays live while the gateway writes it, and eval experiment roots are always live', async () => {
  const released = path.join(root, 'projects/example/tasks/qa/released-slot-task');
  assert.equal((await acquisitionTaskDirToken())(released), 'unowned');
  await withTaskDirWrite(released, async () => {
    assert.equal((await acquisitionTaskDirToken())(released), undefined);
  });
  assert.equal(
    (await acquisitionTaskDirToken())(released),
    'unowned #w1',
    'a write changes the token, so a walk that spans it keeps nothing',
  );
  await assert.rejects(
    withTaskDirWrite(released, async () => {
      throw new Error('copy failed');
    }),
    /copy failed/,
  );
  assert.equal(
    (await acquisitionTaskDirToken())(released),
    'unowned #w2',
    'a failed write releases',
  );
  const evalRoot = path.join(root, 'projects/example/tasks/evals/case-abc-0123456789ab');
  assert.equal((await acquisitionTaskDirToken())(evalRoot), undefined);
});

test('final retention keeps new proof, review loops and learnings without rewriting the judged snapshot', async () => {
  const f = await fixture();
  await writeFile(path.join(f.taskDir, 'artifacts/learnings.md'), '# Earlier learning\n');
  await captureRunOutput(f.runId, false, true);
  const before = getRun(f.runId);
  assert.ok(before?.output?.artifactBundle);
  const judged = structuredClone(before.output);
  const decisions = structuredClone(before.decisions);
  const judgedRef = before.output.artifactBundle;
  const proof = 'artifacts/recipe-runs/proof-3/after.png';
  const review = 'artifacts/pipeline-review-loop-3/review.md';
  for (const file of [proof, review])
    await mkdir(path.dirname(path.join(f.taskDir, file)), { recursive: true });
  await writeFile(path.join(f.taskDir, proof), 'final media payload');
  await writeFile(path.join(f.taskDir, review), '# Final review findings\n');
  await writeFile(path.join(f.taskDir, 'artifacts/learnings.md'), '# Final learning\n');
  await retainFinalRunArtifacts(f.runId);
  const current = getRun(f.runId);
  assert.ok(current?.artifactBundle);
  assert.notEqual(current.artifactBundle.bundleDigest, judgedRef.bundleDigest);
  assert.deepEqual(current.output, judged);
  assert.deepEqual(current.decisions, decisions);
  await rm(f.taskDir, { recursive: true });
  assert.equal(await readRetainedRunText(current, proof), 'final media payload');
  assert.equal(await readRetainedRunText(current, review), '# Final review findings\n');
  assert.equal(await readRetainedRunText(current, 'artifacts/learnings.md'), '# Final learning\n');
  assert.equal(
    await readRetainedRunText(current, 'artifacts/learnings.md', judgedRef),
    '# Earlier learning\n',
  );
});

test('final retention refuses incomplete media while preserving the judged output and source bytes', async () => {
  const f = await fixture();
  await captureRunOutput(f.runId, false, true);
  const judged = structuredClone(getRun(f.runId)?.output);
  const file = path.join(f.taskDir, 'artifacts/final.png');
  await writeFile(file, Buffer.alloc(1024 * 1024, 1));
  const policy = path.join(root, 'home/run-bundle-retention.json');
  await writeFile(
    policy,
    JSON.stringify({
      runBundleRetention: {
        maxBundleBytes: 512 * 1024,
        maxStoreBytes: 100 * 1024 * 1024,
        metadataReserveBytes: 1024 * 1024,
      },
    }),
  );
  try {
    await assert.rejects(retainFinalRunArtifacts(f.runId), /Cannot retain media-capacity/);
    assert.deepEqual(getRun(f.runId)?.output, judged);
    assert.equal((await readFile(file)).length, 1024 * 1024);
  } finally {
    await rm(policy, { force: true });
  }
});

test('explicit retention backfills archived output without changing its captured inventory', async () => {
  const f = await fixture();
  const current = getRun(f.runId)!;
  const capturedAt = '2026-10-30T00:00:00.000Z';
  const manifest: ArtifactRef[] = [
    {
      path: 'artifacts/report.html',
      purpose: 'report',
      sizeBytes: Buffer.byteLength(f.body),
      sha256: createHash('sha256').update(f.body).digest('hex'),
    },
  ];
  updateRun(f.runId, {
    status: 'done',
    completionPolicy: 'default',
    output: {
      capturedAt,
      workerFinished: true,
      artifactManifest: manifest,
      manifestDigest: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
    },
  });
  const before = structuredClone(current.output);
  assert.equal(await archiveRun(f.runId), true);
  assert.equal(getRun(f.runId), undefined);
  const retained = await retainRunArtifacts(f.runId);
  const archived = await getRunWithArchived(f.runId);
  assert.ok(archived);
  assert.equal(archived.status, 'done');
  assert.equal(archived?.output?.capturedAt, capturedAt);
  assert.deepEqual(archived?.output?.artifactManifest, before?.artifactManifest);
  assert.deepEqual(archived?.output?.artifactBundle, retained.ref);
  assert.equal(await readRetainedRunText(archived, 'artifacts/report.html', retained.ref), f.body);
});

test('detail reads reuse the recipe groups of a retained bundle until the run or its retention changes (F366)', async () => {
  // Each run.get re-read the manifest and stat'ed every retained file; ce1c5583 took up to 1.8 s.
  const taskDir = await mkdtemp(path.join(root, 'groups-'));
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  const taskFile = path.join(taskDir, 'TASK.md');
  await writeFile(taskFile, '# Task\n');
  await writeFile(
    path.join(taskDir, 'artifacts/summary.json'),
    JSON.stringify({ status: 'pass', recipeRunId: 'recipe-1' }),
  );
  await writeFile(path.join(taskDir, 'artifacts/notes.txt'), 'retained notes\n');
  const run = makeRun({ taskFile, slotId: undefined });
  await retainRunFixture(run);
  const first = await retainedRecipeRunGroups(run);
  assert.equal(first[0]?.recipeRunId, 'recipe-1');
  assert.equal(await retainedRecipeRunGroups(run), first, 'an unchanged bundle is not read again');
  const edited = { ...run, updatedAt: new Date(Date.parse(run.updatedAt) + 1_000).toISOString() };
  const second = await retainedRecipeRunGroups(edited);
  assert.notEqual(second, first);
  assert.deepEqual(second, first);
  // A retained file that goes missing is seen on the next read, not served from the cache.
  const retainedNotes = path.join(await retainedRunTaskDirectory(edited), 'artifacts/notes.txt');
  await chmod(path.dirname(retainedNotes), 0o700);
  await unlink(retainedNotes);
  const availability = (groups: typeof first) =>
    groups[0]?.artifactManifest?.find((artifact) => artifact.path === 'artifacts/notes.txt')
      ?.availability;
  assert.equal(availability(second), 'available');
  assert.equal(availability(await retainedRecipeRunGroups(edited)), 'missing');
});

test('retainedRecipeRunGroups never fabricates a synthetic current-artifacts group when zero recipes ran', async () => {
  const seededDir = await mkdtemp(path.join(root, 'seeded-only-'));
  await mkdir(path.join(seededDir, 'artifacts'), { recursive: true });
  const seededTaskFile = path.join(seededDir, 'TASK.md');
  await writeFile(seededTaskFile, '# Follow-up task\n');
  await writeFile(
    path.join(seededDir, 'artifacts/recipe.json'),
    JSON.stringify({ version: 1, name: 'seeded-recipe', steps: [] }),
  );
  const seededRun = makeRun({ taskFile: seededTaskFile, slotId: undefined });
  await retainRunFixture(seededRun);
  assert.deepEqual(await retainedRecipeRunGroups(seededRun), []);

  const emptyDir = await mkdtemp(path.join(root, 'empty-artifacts-'));
  await mkdir(path.join(emptyDir, 'artifacts'), { recursive: true });
  const emptyTaskFile = path.join(emptyDir, 'TASK.md');
  await writeFile(emptyTaskFile, '# Empty follow-up task\n');
  const emptyRun = makeRun({ taskFile: emptyTaskFile, slotId: undefined });
  await retainRunFixture(emptyRun);
  assert.deepEqual(await retainedRecipeRunGroups(emptyRun), []);
});
