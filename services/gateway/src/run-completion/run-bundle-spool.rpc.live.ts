// Opt-in protocol proof for the two-tier run-bundle store. A real APFS disk image mounted
// under /Volumes stands in for the external archive volume; it is detached and reattached
// while an isolated gateway captures, serves and archives retained run artifacts.
// FARMSLOT_SPOOL_PROOF_MODE=single-tier proves the unchanged single-store layout instead.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { type GatewayDoctorResult, Methods, type RunGetResult } from '@farmslot/protocol';
import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { createNativeProofFixture } from '../runtime/native-proof-fixture.live-support.js';

const singleTier = process.env.FARMSLOT_SPOOL_PROOF_MODE === 'single-tier';

function hdiutil(...args: string[]): string {
  return execFileSync('hdiutil', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const waitFor = async (check: () => boolean, ms: number) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return true;
};

test('run bundles spool locally while the archive volume is detached', async (t) => {
  const output = process.env.FARMSLOT_SPOOL_PROOF_OUT;
  assert.ok(output, 'FARMSLOT_SPOOL_PROOF_OUT names the proof output directory');
  await mkdir(output, { recursive: true });
  const proofFile = path.join(output, singleTier ? 'single-tier.json' : 'proof.json');
  await writeFile(proofFile, JSON.stringify({ status: 'fail' }) + '\n');
  const root = await mkdtemp(path.join(os.tmpdir(), 'run-bundle-spool-'));
  const volume = `FSSPOOL${randomBytes(4).toString('hex')}`;
  const mountpoint = `/Volumes/${volume}`;
  const image = path.join(root, 'archive.dmg');
  const impostor = path.join(root, 'impostor.dmg');
  const detach = () => {
    if (existsSync(mountpoint)) hdiutil('detach', mountpoint, '-force');
  };
  t.after(detach);
  for (const key of Object.keys(process.env))
    if (
      /^(FARMSLOT_|GATEWAY_|GIT_CONFIG)/.test(key) &&
      key !== 'FARMSLOT_SPOOL_PROOF_OUT' &&
      key !== 'FARMSLOT_SPOOL_PROOF_MODE'
    )
      delete process.env[key];
  const home = path.join(root, 'home');
  Object.assign(process.env, {
    NODE_TEST_CONTEXT: '1',
    GATEWAY_HOST: '127.0.0.1',
    FARMSLOT_ROOT: root,
    FARMSLOT_HOME: home,
    FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  });
  for (const dir of ['home', 'pool', 'projects/proof', 'runs', 'scripts', 'services/gateway'])
    await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(
    path.join(root, 'projects/proof/project.json'),
    JSON.stringify({ name: 'proof' }),
  );
  await writeFile(path.join(root, 'CLAUDE.md'), '# Disposable Farmslot proof\n');
  await writeFile(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
  await writeFile(path.join(root, 'services/gateway/package.json'), '{}');
  await symlink(
    fileURLToPath(new URL('../../../../schemas', import.meta.url)),
    path.join(root, 'schemas'),
  );
  const settingsFile = path.join(
    resolveFarmPaths({ home, role: 'node' }).config,
    'run-bundle-retention.json',
  );
  const coldRoot = singleTier ? path.join(root, 'local-store') : path.join(mountpoint, 'store');
  const writeSettings = async (extra: Record<string, number> = {}) => {
    await mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFile(
      settingsFile,
      JSON.stringify({ runBundleRetention: { storeRoot: coldRoot, ...extra } }),
    );
  };
  if (!singleTier) {
    hdiutil('create', '-size', '256m', '-fs', 'APFS', '-volname', volume, image);
    hdiutil('attach', '-nobrowse', image);
    assert.ok(existsSync(mountpoint), 'archive volume mounted');
  }
  await writeSettings();

  await import('../runtime/mock-pty.test-support.js');
  const fixture = await createNativeProofFixture(t, root);
  // After the fixture's own teardown, which still reads the root.
  t.after(() => rm(root, { recursive: true, force: true }));
  await import('../methods/run.js');
  const { createRun, getRun, updateRun, persistRunNow } = await import('../runs/store.js');
  const { captureRunOutput } = await import('./output.js');
  const retained = await import('./retained-artifacts.js');
  const { getRecentEvents } = await import('../chat/copilot-observer.js');
  await retained.initializeRunBundleStore();
  const spoolRoot = retained.runBundleSpoolRoot();
  const rpcGet = (runId: string) => fixture.client.call<RunGetResult>(Methods.RUN_GET, { runId });
  const doctorSpool = async () => {
    const doctor = await fixture.client.call<GatewayDoctorResult>(Methods.GATEWAY_DOCTOR, {
      sectionId: 'workspace',
    });
    return doctor.sections
      .flatMap((section) => section.checks)
      .find((check) => check.id === 'run-bundle-spool');
  };

  /** A run with an on-disk task: report, acceptance ledger and media under artifacts/. */
  const taskRun = async (label: string, media: Record<string, number> = {}) => {
    const run = createRun({
      flowType: 'dev',
      project: 'proof',
      ticketOrPr: `Spool proof ${label}`,
      mode: 'validation',
    });
    const taskDir = path.join(root, 'projects/proof/tasks/dev', run.id);
    await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
    await writeFile(path.join(taskDir, 'TASK.md'), `# ${label}\n`);
    await writeFile(path.join(taskDir, 'artifacts/report.md'), `# Report ${label}\n`);
    const acceptance = JSON.stringify({ criteria: [{ id: 'AC-1', verdict: 'pass', label }] });
    await writeFile(path.join(taskDir, 'artifacts/acceptance-status.json'), acceptance);
    for (const [name, bytes] of Object.entries(media))
      await writeFile(path.join(taskDir, 'artifacts', name), randomBytes(bytes));
    updateRun(run.id, { taskFile: path.join(taskDir, 'TASK.md') });
    return { id: run.id, taskDir, acceptance };
  };
  const capture = async (runId: string) => {
    await captureRunOutput(runId, false, true);
    const run = getRun(runId)!;
    assert.ok(run.artifactBundle, `run ${runId} retained a bundle`);
    return run.artifactBundle.bundleDigest;
  };
  const inRoot = (store: string, digest: string) =>
    existsSync(path.join(store, 'sha256', digest, 'manifest.json'));
  const finish = async (runId: string) =>
    persistRunNow(updateRun(runId, { status: 'done' }), 'spool proof terminal');

  if (singleTier) {
    // AC-4: a store on the gateway's own volume stays the one store it always was.
    const single = await taskRun('single tier');
    const digest = await capture(single.id);
    const readback = await rpcGet(single.id);
    const proof = {
      status: 'pass',
      tiered: retained.runBundleTiered(),
      storeRoot: retained.runBundleStoreRoot(),
      bundleInStoreRoot: inRoot(coldRoot, digest),
      spoolCreated: existsSync(spoolRoot),
      runGetOffline: readback.retainedArtifactsOffline ?? null,
      liveRecipeBundle: readback.run.liveRecipeContext?.artifactBundle?.bundleDigest === digest,
      doctorSpoolCheck: (await doctorSpool()) ?? null,
    };
    assert.equal(proof.tiered, false);
    assert.equal(proof.bundleInStoreRoot, true);
    assert.equal(proof.spoolCreated, false);
    assert.equal(proof.doctorSpoolCheck, null);
    await writeFile(proofFile, JSON.stringify(proof, null, 2) + '\n');
    return;
  }

  // Historical run archived to the cold store while it is mounted.
  const historical = await taskRun('historical');
  const historicalDigest = await capture(historical.id);
  await finish(historical.id);
  const historicalInCold = inRoot(coldRoot, historicalDigest);

  // The archive volume drops off the bus.
  detach();
  const offline = retained.coldRunBundleStoreOffline();
  assert.ok(offline, 'detached archive volume reads as offline');

  // AC-1: new and active runs keep capturing into the hot spool.
  const active = await taskRun('active', { 'recording.mp4': 64 * 1024 });
  await retained.reserveRunArtifactMetadata(getRun(active.id)!);
  const firstDigest = await capture(active.id);
  const firstInSpool = inRoot(spoolRoot, firstDigest);
  // A later capture of the same run stays in the tier holding its current bundle.
  const activeDigest = await capture(active.id);
  const ac1Tiers = {
    firstInSpool,
    inSpool: inRoot(spoolRoot, activeDigest),
    inCold: existsSync(path.join(coldRoot, 'sha256', activeDigest)),
  };
  const activeRun = getRun(active.id)!;
  await retained.qualifyRetainedRunMetadata(activeRun);
  const activeAcceptance = await retained.readOptionalRetainedRunText(
    activeRun,
    'artifacts/acceptance-status.json',
  );
  const readAll = async (runId: string) => {
    const run = getRun(runId)!;
    const files = await retained.retainedRunArtifactManifest(run);
    // Each read hashes the payload against its manifest entry.
    for (const file of files) await retained.readRetainedRunText(run, file.path);
    return files.length;
  };
  const activeEvidence = await readAll(active.id);
  // The engine's complete step: its capture and report readers run against the spool. No slot,
  // so the best-effort mirror refresh is skipped as the pipeline allows; PR mutation is off.
  const { runCompletionPipeline } = await import('./orchestrator.js');
  const completion = await runCompletionPipeline(active.id, {
    suppressPrMutation: true,
    skipRetrospective: true,
  }).then(
    (result) => ({ ok: true, artifacts: result.artifacts.length }),
    (error: Error) => ({ ok: false, error: `${error.name}: ${error.message}` }),
  );
  const completedDigest = getRun(active.id)!.artifactBundle!.bundleDigest;
  const completionInSpool = inRoot(spoolRoot, completedDigest);
  // AC-2: run.get serves the spooled run and keeps the archived one readable.
  const activeGet = await rpcGet(active.id);
  const historicalGet = await rpcGet(historical.id);
  const live = await taskRun('still live');
  const liveDigest = await capture(live.id);
  const offlineDoctor = await doctorSpool();

  // AC-4: the spool cap refuses media past its budget and warns while the cold store is offline.
  // Admission charges the source task tree too, so the cap leaves room for metadata only.
  await writeSettings({ maxSpoolBytes: 1792 * 1024, metadataReserveBytes: 4096 });
  const capped = await taskRun('capped', { 'oversize.mp4': 1024 * 1024 });
  const cappedCapture = await captureRunOutput(capped.id, false, true).then(
    () => getRun(capped.id)?.output?.retentionMissingData?.join(', ') ?? 'retained',
    (error: Error) => `${error.name}: ${error.message}`,
  );
  const cappedUsage = await retained.runBundleSpoolStatus();
  const spoolWarnings = getRecentEvents()
    .filter((event) => event.type === 'run-bundle.spool')
    .map((event) => event.summary);
  const cappedSourceKept = existsSync(path.join(capped.taskDir, 'artifacts/oversize.mp4'));
  await writeSettings();

  // AC-3: settled runs archive; first prove an unpaired volume and a mid-flush drop keep the spool.
  await finish(active.id);
  await finish(capped.id);
  hdiutil('create', '-size', '32m', '-fs', 'APFS', '-volname', volume, impostor);
  hdiutil('attach', '-nobrowse', impostor);
  await mkdir(coldRoot, { recursive: true });
  await writeFile(
    path.join(coldRoot, 'store.json'),
    JSON.stringify({ version: 1, id: 'other-store', runsDir: '/elsewhere', root: coldRoot }),
  );
  const unpaired = await retained.archiveRunBundleSpool().then(
    () => 'flushed',
    (error: Error) => error.message,
  );
  const impostorUntouched = !existsSync(path.join(coldRoot, 'sha256'));
  detach();
  const spoolAfterUnpaired = inRoot(spoolRoot, activeDigest);

  const heavy = await taskRun(
    'mid-flush',
    Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`clip-${i}.mp4`, 6 * 1024 ** 2])),
  );
  const heavyDigest = await capture(heavy.id);
  await finish(heavy.id);
  hdiutil('attach', '-nobrowse', image);
  const flushing = retained.archiveRunBundleSpool().then(
    () => 'flushed',
    (error: Error) => error.message,
  );
  const heavyStage = path.join(coldRoot, 'staging', `spool-${heavyDigest}`);
  const caughtMidFlush = await waitFor(() => existsSync(heavyStage), 30_000);
  detach();
  const midFlush = await flushing;
  const heavyKept = inRoot(spoolRoot, heavyDigest);
  // The spool copy still verifies byte for byte after the interrupted flush.
  const heavyBundle = await readAll(heavy.id);

  // Remount: the paired volume returns and every settled bundle moves out of the spool.
  hdiutil('attach', '-nobrowse', image);
  assert.equal(retained.coldRunBundleStoreOffline(), undefined);
  const flushed = await retained.archiveRunBundleSpool();
  const afterFlush = {
    activeInCold: inRoot(coldRoot, activeDigest),
    activeInSpool: inRoot(spoolRoot, activeDigest),
    heavyInCold: inRoot(coldRoot, heavyDigest),
    heavyInSpool: inRoot(spoolRoot, heavyDigest),
    liveStillSpooled: inRoot(spoolRoot, liveDigest),
    staging: (await readdir(path.join(coldRoot, 'staging'))).filter((name) =>
      name.startsWith('spool-'),
    ),
  };
  const coldActiveRun = getRun(active.id)!;
  const coldAcceptance = await retained.readOptionalRetainedRunText(
    coldActiveRun,
    'artifacts/acceptance-status.json',
  );
  const coldGet = await rpcGet(active.id);
  const historicalOnline = await rpcGet(historical.id);
  const heavyCold = await readAll(heavy.id);
  const onlineDoctor = await doctorSpool();

  const proof = {
    status: 'pass',
    target: 'isolated gateway, real APFS disk image under /Volumes',
    coldRoot,
    spoolRoot,
    historical: { digest: historicalDigest, inCold: historicalInCold },
    offline,
    ac1: {
      createdWhileOffline: Boolean(activeRun.id),
      digests: [firstDigest, activeDigest],
      ...ac1Tiers,
      acceptanceRead: activeAcceptance === active.acceptance,
      verifiedFiles: activeEvidence,
      completion,
      completionInSpool,
    },
    ac2: {
      activeRunGetBundle:
        activeGet.run.liveRecipeContext?.artifactBundle?.bundleDigest === activeDigest,
      activeOffline: activeGet.retainedArtifactsOffline ?? null,
      historicalRunId: historicalGet.run.id,
      historicalOffline: historicalGet.retainedArtifactsOffline ?? null,
      doctorOffline: offlineDoctor ?? null,
    },
    ac4: {
      cappedCapture,
      cappedSourceKept,
      cappedUsage,
      spoolWarnings,
    },
    ac3: {
      unpaired,
      impostorUntouched,
      spoolAfterUnpaired,
      caughtMidFlush,
      midFlush,
      heavyKept,
      heavyVerifiedFiles: heavyBundle,
      flushed,
      afterFlush,
      coldAcceptanceRead: coldAcceptance === active.acceptance,
      coldRunGetBundle:
        coldGet.run.liveRecipeContext?.artifactBundle?.bundleDigest === activeDigest,
      coldRunGetOffline: coldGet.retainedArtifactsOffline ?? null,
      historicalOnlineOffline: historicalOnline.retainedArtifactsOffline ?? null,
      heavyColdVerifiedFiles: heavyCold,
      doctorOnline: onlineDoctor ?? null,
    },
  };
  await writeFile(proofFile, JSON.stringify(proof, null, 2) + '\n');
  assert.equal(proof.ac1.firstInSpool, true);
  assert.equal(proof.ac1.inSpool, true);
  assert.equal(proof.ac1.inCold, false);
  assert.equal(proof.ac1.acceptanceRead, true);
  assert.equal(proof.ac2.activeRunGetBundle, true);
  assert.match(proof.ac2.historicalOffline ?? '', /offline volume/);
  assert.match(cappedCapture, /media-capacity:artifacts\/oversize\.mp4/);
  assert.equal(cappedSourceKept, true);
  assert.ok(spoolWarnings.some((warning) => /reached its .* cap/.test(warning)));
  assert.ok(cappedUsage && cappedUsage.bytes <= 1792 * 1024);
  assert.match(proof.ac3.unpaired, /different Run store/);
  assert.equal(proof.ac3.spoolAfterUnpaired, true);
  assert.equal(proof.ac3.caughtMidFlush, true);
  assert.notEqual(proof.ac3.midFlush, 'flushed');
  assert.equal(proof.ac3.heavyKept, true);
  assert.equal(afterFlush.activeInCold && afterFlush.heavyInCold, true);
  assert.equal(afterFlush.activeInSpool || afterFlush.heavyInSpool, false);
  assert.equal(afterFlush.liveStillSpooled, true);
  assert.equal(proof.ac3.coldAcceptanceRead, true);
  assert.equal(proof.ac3.coldRunGetOffline, null);
});
