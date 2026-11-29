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

// tiered: the store on a disk image under /Volumes. device-mount: the same image mounted at a
// plain directory, so only its device identity marks it separate. single-tier: a local store.
const mode = process.env.FARMSLOT_SPOOL_PROOF_MODE ?? 'tiered';
const singleTier = mode === 'single-tier';
const deviceMount = mode === 'device-mount';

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

/** The checkout this proof ran from, so its results bind to a recorded source identity. */
function sourceIdentity() {
  const repo = fileURLToPath(new URL('../../../../', import.meta.url));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  return {
    commit: git('rev-parse', 'HEAD'),
    clean: git('status', '--porcelain', '--untracked-files=no') === '',
  };
}

test('run bundles spool locally while the archive volume is detached', async (t) => {
  const source = sourceIdentity();
  const output = process.env.FARMSLOT_SPOOL_PROOF_OUT;
  assert.ok(output, 'FARMSLOT_SPOOL_PROOF_OUT names the proof output directory');
  await mkdir(output, { recursive: true });
  const proofFile = path.join(output, mode === 'tiered' ? 'proof.json' : `${mode}.json`);
  await writeFile(proofFile, JSON.stringify({ status: 'fail' }) + '\n');
  const root = await mkdtemp(path.join(os.tmpdir(), 'run-bundle-spool-'));
  const volume = `FSSPOOL${randomBytes(4).toString('hex')}`;
  const mountpoint = deviceMount ? path.join(root, 'mnt') : `/Volumes/${volume}`;
  const image = path.join(root, 'archive.dmg');
  const impostor = path.join(root, 'impostor.dmg');
  const blank = path.join(root, 'blank.dmg');
  let mounted = false;
  const attach = async (disk: string) => {
    if (deviceMount) {
      await mkdir(mountpoint, { recursive: true });
      hdiutil('attach', '-nobrowse', '-mountpoint', mountpoint, disk);
    } else hdiutil('attach', '-nobrowse', disk);
    mounted = true;
  };
  const detach = () => {
    if (mounted) hdiutil('detach', mountpoint, '-force');
    mounted = false;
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
    await attach(image);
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
  t.after(retained.stopRunBundleStoreWatch);
  if (mode === 'tiered') {
    // The gateway's own storage-volume watcher is the /Volumes remount trigger.
    const { startFileWatcher } = await import('../fleet/state.js');
    const observation = startFileWatcher();
    await observation.ready;
    t.after(() => observation.close());
  }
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
  const capture = async (runId: string, workerFinished = true) => {
    await captureRunOutput(runId, false, workerFinished);
    const run = getRun(runId)!;
    assert.ok(run.artifactBundle, `run ${runId} retained a bundle`);
    return run.artifactBundle.bundleDigest;
  };
  const inRoot = (store: string, digest: string) =>
    existsSync(path.join(store, 'sha256', digest, 'manifest.json'));
  const finish = async (runId: string) =>
    persistRunNow(updateRun(runId, { status: 'done' }), 'spool proof terminal');
  const readAll = async (runId: string) => {
    const run = getRun(runId)!;
    const files = await retained.retainedRunArtifactManifest(run);
    // Each read hashes the payload against its manifest entry.
    for (const file of files) await retained.readRetainedRunText(run, file.path);
    return files.length;
  };
  /** The gateway's cold-store watch, not the proof, starts the flush that empties the spool on remount. */
  const autoFlushed = (digests: string[]) =>
    waitFor(
      () => digests.every((digest) => inRoot(coldRoot, digest) && !inRoot(spoolRoot, digest)),
      30_000,
    );

  if (deviceMount) {
    // A separate mount outside /Volumes: only its device marks it. Detaching it must keep the
    // tier, spool captures, and remounting must flush them through the store.json watcher.
    const historical = await taskRun('device historical');
    const historicalDigest = await capture(historical.id);
    await finish(historical.id);
    const mountedTiered = retained.runBundleTiered();
    const historicalInCold = inRoot(coldRoot, historicalDigest);
    detach();
    const proof = {
      status: 'pass',
      source,
      mountpoint,
      mountedTiered,
      historicalInCold,
      detachedTiered: retained.runBundleTiered(),
      detachedOffline: retained.coldRunBundleStoreOffline() ?? null,
      active: {} as Record<string, unknown>,
    };
    const active = await taskRun('device active');
    const activeDigest = await capture(active.id);
    const historicalGet = await rpcGet(historical.id);
    await finish(active.id);
    proof.active = {
      inSpool: inRoot(spoolRoot, activeDigest),
      historicalOffline: historicalGet.retainedArtifactsOffline ?? null,
    };
    await attach(image);
    const flushedByWatcher = await autoFlushed([activeDigest]);
    const coldGet = await rpcGet(active.id);
    Object.assign(proof.active, {
      flushedByWatcher,
      coldVerifiedFiles: await readAll(active.id),
      coldRunGetOffline: coldGet.retainedArtifactsOffline ?? null,
    });
    await writeFile(proofFile, JSON.stringify(proof, null, 2) + '\n');
    assert.equal(proof.mountedTiered, true);
    assert.equal(proof.detachedTiered, true);
    assert.ok(proof.detachedOffline);
    assert.equal(proof.active.inSpool, true);
    assert.match(String(proof.active.historicalOffline), /offline volume/);
    assert.equal(flushedByWatcher, true);
    return;
  }

  if (singleTier) {
    // AC-4: a store on the gateway's own volume stays the one store it always was.
    const single = await taskRun('single tier');
    const digest = await capture(single.id);
    const readback = await rpcGet(single.id);
    const proof = {
      status: 'pass',
      source,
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
  // A run already live, and capturing to the cold store, when the volume drops.
  const early = await taskRun('live before detach');
  const earlyColdDigest = await capture(early.id, false);
  const earlyKeyStable = (await capture(early.id, false)) === earlyColdDigest;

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
  const activeEvidence = await readAll(active.id);
  // The same capture key replayed after the gateway switched tiers, then publication inputs.
  const earlyReplayDigest = await capture(early.id, false);
  await captureRunOutput(early.id, false, true, { forPublication: true });
  await retained.qualifyRetainedRunMetadata(getRun(early.id)!);
  const earlyReplay = {
    keyStable: earlyKeyStable,
    coldDigest: earlyColdDigest,
    replayInSpool: inRoot(spoolRoot, earlyReplayDigest),
    publicationInSpool: inRoot(spoolRoot, getRun(early.id)!.artifactBundle!.bundleDigest),
    verifiedFiles: await readAll(early.id),
  };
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
  await finish(early.id);
  // A blank replacement disk at the paired path: startup and the hourly check must not adopt it.
  hdiutil('create', '-size', '32m', '-fs', 'APFS', '-volname', volume, blank);
  await attach(blank);
  await mkdir(coldRoot, { recursive: true });
  await retained.initializeRunBundleStore();
  await retained.warnRunBundleCapacity();
  const blankFlush = await retained.archiveRunBundleSpool();
  const blankReplacement = {
    ownerCreated: existsSync(path.join(coldRoot, 'store.json')),
    offline: retained.coldRunBundleStoreOffline() ?? null,
    flush: blankFlush ?? null,
    spoolKept: inRoot(spoolRoot, activeDigest),
    bundlesWritten: existsSync(path.join(coldRoot, 'sha256')),
  };
  detach();
  hdiutil('create', '-size', '32m', '-fs', 'APFS', '-volname', volume, impostor);
  await attach(impostor);
  await mkdir(coldRoot, { recursive: true });
  await writeFile(
    path.join(coldRoot, 'store.json'),
    JSON.stringify({ version: 1, id: 'other-store', runsDir: '/elsewhere', root: coldRoot }),
  );
  // Live capture and reads treat the foreign disk as offline; archival refuses it by name.
  await retained.initializeRunBundleStore();
  const foreignRun = await taskRun('foreign volume mounted');
  await retained.reserveRunArtifactMetadata(getRun(foreignRun.id)!);
  const foreignDigest = await capture(foreignRun.id);
  const foreignHistorical = await rpcGet(historical.id);
  const foreignVolume = {
    offline: retained.coldRunBundleStoreOffline() ?? null,
    captureInSpool: inRoot(spoolRoot, foreignDigest),
    historicalOffline: foreignHistorical.retainedArtifactsOffline ?? null,
  };
  await finish(foreignRun.id);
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
  await attach(image);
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

  // Remount: the paired volume returns and the store.json watcher flushes every settled bundle.
  await attach(image);
  assert.equal(retained.coldRunBundleStoreOffline(), undefined);
  const flushedByWatcher = await autoFlushed([
    activeDigest,
    heavyDigest,
    earlyReplayDigest,
    foreignDigest,
  ]);
  const flushed = await retained.archiveRunBundleSpool();
  const afterFlush = {
    activeInCold: inRoot(coldRoot, activeDigest),
    activeInSpool: inRoot(spoolRoot, activeDigest),
    heavyInCold: inRoot(coldRoot, heavyDigest),
    heavyInSpool: inRoot(spoolRoot, heavyDigest),
    liveStillSpooled: inRoot(spoolRoot, liveDigest),
    earlyColdKept: inRoot(coldRoot, earlyColdDigest),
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
    source,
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
      earlyReplay,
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
      foreignVolume,
      blankReplacement,
      flushedByWatcher,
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
  assert.match(String(foreignVolume.offline), /different Run store/);
  assert.equal(foreignVolume.captureInSpool, true);
  assert.match(String(foreignVolume.historicalOffline), /offline volume/);
  assert.equal(earlyReplay.keyStable, true);
  assert.equal(earlyReplay.replayInSpool, true);
  assert.equal(blankReplacement.ownerCreated, false);
  assert.ok(blankReplacement.offline);
  assert.equal(blankReplacement.spoolKept, true);
  assert.equal(flushedByWatcher, true);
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
