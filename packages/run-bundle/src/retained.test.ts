import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import lockfile, { type LockOptions } from 'proper-lockfile';

import type { ArtifactRef, Run, RunArtifactBundleRef, RunDecision } from '@farmslot/protocol';

import { appendDecisionHistoryFile, decisionHistoryFile } from './decision-history.js';
import { exportRunsToBundle } from './export.js';
import { importBundle } from './import.js';
import {
  collectRunBundleGarbage,
  forgetAcquisitionFootprints,
  forgetRunBundleStoreChargeCache,
  materializeRunBundle,
  type MaterializeRunBundleRequest,
  openRunBundleStore,
  readRetainedRunBundle,
  readRunBundleAvailability,
  reserveRunBundleMetadata,
  resolveRunBundleEntry,
  runBundleAdmissionUsage,
  RunBundleCapacityError,
  runBundleHousekeepingPaths,
  withRunBundleLockWaitBudget,
  withRunBundleStoreLock,
} from './retained.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'retained-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'projects/demo/tasks/qa/case');
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  const run: Run = {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    familyId: 'family',
    lane: 'production',
    flowType: 'qa',
    mode: 'validation',
    completionPolicy: 'artifact-only',
    status: 'done',
    project: 'demo',
    ticketOrPr: 'QA',
    slotId: null,
    branch: null,
    taskFile: path.join(taskDir, 'TASK.md'),
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'scripted', runner: 'scripted' },
    createdAt: '2026-10-15T00:00:00.000Z',
    updatedAt: '2026-10-15T00:00:00.000Z',
  };
  const artifacts: ArtifactRef[] = [];
  for (const [name, body] of Object.entries({
    'report.html': '<h1>Retained report</h1>',
    'capture.mp4': 'video bytes',
  })) {
    await writeFile(path.join(taskDir, 'artifacts', name), body);
    artifacts.push({
      path: `artifacts/${name}`,
      purpose: name === 'report.html' ? 'report' : 'video',
      sha256: createHash('sha256').update(body).digest('hex'),
      sizeBytes: Buffer.byteLength(body),
    });
  }
  const store = await openRunBundleStore({
    runsDir: path.join(root, '.runs'),
    home: path.join(root, 'home'),
    create: true,
  });
  const refs: RunArtifactBundleRef[] = [];
  const request: MaterializeRunBundleRequest = {
    store,
    farmslotRoot: root,
    run,
    taskDir,
    artifacts,
    manifestDigest: 'original-inventory',
    captureKey: 'generation-1:original-inventory',
    commit: async (ref) => {
      refs.push(ref);
    },
  };
  return { root, taskDir, run, artifacts, store, refs, request };
}

test('retained report survives source mutation/removal and cold store reopen with no slot dependency', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  assert.equal(result.manifest.version, 1);
  assert.equal(result.manifest.profile, 'reference');
  assert.deepEqual(result.missingData, []);
  assert.equal(result.ref.manifestDigest, 'original-inventory');
  await writeFile(path.join(f.taskDir, 'artifacts/report.html'), 'mutable slot successor');
  await rm(f.taskDir, { recursive: true });
  const store = await openRunBundleStore({
    runsDir: f.store.runsDir,
    home: path.join(f.root, 'sandbox-auth'),
  });
  assert.deepEqual(store, f.store);
  const report = await resolveRunBundleEntry({
    store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/report.html',
  });
  assert.equal(await readFile(report.path, 'utf8'), '<h1>Retained report</h1>');
  const retried = await materializeRunBundle(f.request);
  assert.deepEqual(retried.ref, result.ref);
  assert.equal(retried.manifest.exportedAt, result.manifest.exportedAt);
  assert.equal(retried.manifest.bundleId, result.manifest.bundleId);
});

test('gateway-written files are retained from their own directory, not the source task', async (t) => {
  const f = await fixture(t);
  const gatewayDir = path.join(f.root, 'gateway-task');
  await mkdir(path.join(gatewayDir, 'artifacts'), { recursive: true });
  const body = 'diff --git a/f b/f\n';
  await writeFile(path.join(gatewayDir, 'artifacts/package.diff'), body);
  await writeFile(path.join(f.taskDir, 'artifacts/package.diff'), 'stale source copy');
  const diff: ArtifactRef = {
    path: 'artifacts/package.diff',
    purpose: 'diff',
    sha256: createHash('sha256').update(body).digest('hex'),
    sizeBytes: Buffer.byteLength(body),
  };
  const result = await materializeRunBundle({
    ...f.request,
    artifacts: [...f.artifacts, diff],
    gatewayFiles: { taskDir: gatewayDir, paths: [diff.path] },
  });
  assert.deepEqual(result.missingData, []);
  for (const [file, expected] of [
    [diff.path, body],
    ['artifacts/report.html', '<h1>Retained report</h1>'],
  ]) {
    const entry = await resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: f.run.id,
      path: file,
    });
    assert.equal(await readFile(entry.path, 'utf8'), expected);
  }
});

test('a screenshot whose name mentions a token is retained; a token file or secrets folder is not', async (t) => {
  const f = await fixture(t);
  const declared: ArtifactRef[] = [];
  for (const [name, body] of [
    ['screenshots/evidence-ac3-token-format.png', 'png bytes'],
    ['api-token.txt', 'not for the bundle'],
    ['token.pem', 'key bytes'],
    ['credentials.json', '{}'],
    ['secrets/shot.png', 'png under a sensitive folder'],
    ['client-secret.png/id_rsa', 'key under a media-named folder'],
  ]) {
    await mkdir(path.dirname(path.join(f.taskDir, 'artifacts', name)), { recursive: true });
    await writeFile(path.join(f.taskDir, 'artifacts', name), body);
    declared.push({
      path: `artifacts/${name}`,
      purpose: name.endsWith('.png') ? 'screenshot' : 'other',
      sha256: createHash('sha256').update(body).digest('hex'),
      sizeBytes: Buffer.byteLength(body),
    });
  }
  const result = await materializeRunBundle({
    ...f.request,
    artifacts: [...f.artifacts, ...declared],
  });
  assert.deepEqual(result.missingData, [
    'excluded:artifacts/api-token.txt',
    'excluded:artifacts/client-secret.png/id_rsa',
    'excluded:artifacts/credentials.json',
    'excluded:artifacts/token.pem',
    'excluded:artifacts/secrets/shot.png',
  ]);
  const entry = await resolveRunBundleEntry({
    store: f.store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/screenshots/evidence-ac3-token-format.png',
  });
  assert.equal(await readFile(entry.path, 'utf8'), 'png bytes');
});

test('published capture retries its failed Run commit with identical manifest and no source read', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    materializeRunBundle({
      ...f.request,
      commit: async () => {
        throw new Error('interrupted reference write');
      },
    }),
    /interrupted reference write/,
  );
  await rm(f.taskDir, { recursive: true });
  const result = await materializeRunBundle(f.request);
  assert.equal(f.refs[0]?.bundleDigest, result.ref.bundleDigest);
  assert.equal(
    (await readRetainedRunBundle(f.store, result.ref, f.run.id)).manifest.bundleId,
    result.manifest.bundleId,
  );
});

test('shared Run store resolves its owner root; isolated auth home cannot establish or rebind it', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    openRunBundleStore({
      runsDir: path.join(f.root, 'unpaired-runs'),
      home: path.join(f.root, 'sandbox'),
    }),
    /pairing is missing/,
  );
  const foreign = await openRunBundleStore({
    runsDir: path.join(f.root, 'foreign-runs'),
    home: path.join(f.root, 'foreign-home'),
    create: true,
  });
  const result = await materializeRunBundle(f.request);
  await assert.rejects(
    resolveRunBundleEntry({
      store: foreign,
      ref: result.ref,
      runId: f.run.id,
      path: 'artifacts/report.html',
    }),
    /another Run store/,
  );
  await assert.rejects(
    resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',
      path: 'artifacts/report.html',
    }),
    /does not belong/,
  );
  await assert.rejects(
    resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: f.run.id,
      path: '../report.html',
    }),
    /Unsafe/,
  );
  await assert.rejects(
    openRunBundleStore({
      runsDir: path.join(f.root, 'different-runs'),
      home: path.join(f.root, 'home'),
      create: true,
    }),
    /different Run store/,
  );
});

test('a reader names media the capture declared it could not retain', async (t) => {
  // Run 8cff6e80: every proof still was refused for capacity, and review then
  // failed on a bare ENOENT realpath of the first one.
  const f = await fixture(t);
  await writeFile(path.join(f.taskDir, 'artifacts/capture.mp4'), Buffer.alloc(60_000));
  f.artifacts[1]!.sha256 = createHash('sha256').update(Buffer.alloc(60_000)).digest('hex');
  const result = await materializeRunBundle({
    ...f.request,
    policy: {
      maxBundleBytes: 200_000,
      maxStoreBytes: 200_000,
      metadataReserveBytes: 150_000,
      mediaRetentionDays: 30,
    },
  });
  assert.deepEqual(result.missingData, ['media-capacity:artifacts/capture.mp4']);
  await assert.rejects(
    resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: f.run.id,
      path: 'artifacts/capture.mp4',
    }),
    { code: 'ENOENT', message: 'Artifact not retained (media-capacity): artifacts/capture.mp4' },
  );
});

test('media cannot consume the report reserve; metadata remains readable and missing media is explicit', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.taskDir, 'artifacts/capture.mp4'), Buffer.alloc(60_000));
  f.artifacts[1]!.sha256 = createHash('sha256').update(Buffer.alloc(60_000)).digest('hex');
  const result = await materializeRunBundle({
    ...f.request,
    policy: {
      maxBundleBytes: 200_000,
      maxStoreBytes: 200_000,
      metadataReserveBytes: 150_000,
      mediaRetentionDays: 30,
    },
  });
  assert.deepEqual(result.missingData, ['media-capacity:artifacts/capture.mp4']);
  const report = await resolveRunBundleEntry({
    store: f.store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/report.html',
  });
  assert.equal(await readFile(report.path, 'utf8'), '<h1>Retained report</h1>');
  await assert.rejects(
    resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: f.run.id,
      path: 'artifacts/capture.mp4',
    }),
    { code: 'ENOENT' },
  );
  const repaired = await materializeRunBundle(f.request);
  assert.deepEqual(repaired.ref, result.ref);
  assert.deepEqual(repaired.missingData, []);
  assert.equal(
    (
      await resolveRunBundleEntry({
        store: f.store,
        ref: result.ref,
        runId: f.run.id,
        path: 'artifacts/capture.mp4',
      })
    ).bytes,
    60_000,
  );
});

test('changed historical bytes stay readable but keep the original expected inventory identity', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.taskDir, 'artifacts/report.html'), '<p>Changed before retention</p>');
  await assert.rejects(materializeRunBundle(f.request), /changed while retaining/);
  assert.equal(f.refs.length, 0);
  const result = await materializeRunBundle({ ...f.request, allowChanged: true });
  assert.deepEqual(result.missingData, ['changed:artifacts/report.html']);
  assert.equal(result.ref.manifestDigest, f.request.manifestDigest);
  const report = await resolveRunBundleEntry({
    store: f.store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/report.html',
  });
  assert.equal(await readFile(report.path, 'utf8'), '<p>Changed before retention</p>');
  assert.notEqual(report.sha256, f.artifacts[0]!.sha256);
});

test('concurrent identical captures serialize the reference commit and reuse one capture', async (t) => {
  const f = await fixture(t);
  const historical = path.join(f.root, '.sandbox/old/tasks/nested');
  await mkdir(historical, { recursive: true });
  await writeFile(path.join(historical, 'old-media.mp4'), 'old media');
  await symlink(f.taskDir, path.join(historical, 'linked-task'));
  const results = await Promise.all([
    materializeRunBundle(f.request),
    materializeRunBundle(f.request),
  ]);
  assert.deepEqual(results[0]!.ref, results[1]!.ref);
  assert.ok(f.refs.length >= 2);
  assert.ok(f.refs.every((ref) => ref.bundleDigest === results[0]!.ref.bundleDigest));
  const scan = results[0]!.acquisitionScan;
  assert.equal(scan, results[1]!.acquisitionScan, 'concurrent captures share the measured scan');
  assert.equal(scan.fileCount, 3, 'count regular files across both roots, without following links');
  assert.equal(scan.bytes, f.artifacts.reduce((sum, artifact) => sum + artifact.sizeBytes!, 0) + 9);
  assert.ok(Number.isFinite(scan.durationMs) && scan.durationMs >= 0);
});

test('GC preserves pending media, archives expired completed media, and leaves report/manifest bytes unchanged', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const initialAvailability = await readRunBundleAvailability(f.store, result.ref, f.run.id);
  const bundle = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  const originalManifest = await readFile(path.join(bundle.directory, 'manifest.json'));
  const pending: Run = {
    ...f.run,
    artifactBundle: result.ref,
    decisions: [
      {
        id: 'review',
        type: 'engine_output_review',
        title: 'Review',
        description: '',
        actions: [],
        createdAt: f.run.createdAt,
        payload: {
          kind: 'output-review',
          manifestDigest: 'original-inventory',
          reportPath: 'artifacts/report.html',
          artifactBundle: result.ref,
        },
      },
    ],
  };
  await writeFile(path.join(f.store.runsDir, `${pending.id}.json`), JSON.stringify(pending));
  const future = Date.now() + 31 * 86_400_000;
  const archiveRoot = path.join(f.root, 'media-archive');
  await mkdir(archiveRoot);
  assert.equal(
    (
      await collectRunBundleGarbage(f.store, undefined, future, {
        archiveRoot,
        farmslotRoot: f.root,
      })
    ).reclaimedBytes,
    0,
  );
  pending.decisions[0]!.resolvedAt = f.run.createdAt;
  await writeFile(path.join(f.store.runsDir, `${pending.id}.json`), JSON.stringify(pending));
  const swept = await collectRunBundleGarbage(f.store, undefined, future, {
    archiveRoot,
    farmslotRoot: f.root,
  });
  assert.ok(swept.reclaimedBytes > 0);
  assert.deepEqual(swept.prunedPaths, []);
  const report = await resolveRunBundleEntry({
    store: f.store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/report.html',
  });
  assert.equal(await readFile(report.path, 'utf8'), '<h1>Retained report</h1>');
  assert.deepEqual(await readFile(path.join(bundle.directory, 'manifest.json')), originalManifest);
  const archived = await resolveRunBundleEntry({
    store: f.store,
    ref: result.ref,
    runId: f.run.id,
    path: 'artifacts/capture.mp4',
  });
  assert.equal(await readFile(archived.path, 'utf8'), 'video bytes');
  const pruned = await readRunBundleAvailability(f.store, result.ref, f.run.id);
  assert.equal(pruned.revision, initialAvailability.revision + 1);
  const restored = await materializeRunBundle({
    ...f.request,
    captureKey: 'explicit-media-recovery',
    existingRef: result.ref,
  });
  assert.deepEqual(restored.ref, result.ref);
  assert.deepEqual(restored.missingData, []);
  assert.deepEqual(await readRunBundleAvailability(f.store, result.ref, f.run.id), pruned);
  assert.deepEqual(await readFile(path.join(bundle.directory, 'manifest.json')), originalManifest);
});

test('portable export/import creates target-owned retained refs before temporary input cleanup', async (t) => {
  const f = await fixture(t);
  f.run.output = {
    capturedAt: f.run.createdAt,
    workerFinished: true,
    artifactManifest: f.artifacts,
    manifestDigest: f.request.manifestDigest,
    reportPath: 'artifacts/report.html',
  };
  const captured = await materializeRunBundle({
    ...f.request,
    commit: async (ref) => {
      f.run.artifactBundle = ref;
      f.run.output!.artifactBundle = ref;
      await writeFile(path.join(f.store.runsDir, `${f.run.id}.json`), JSON.stringify(f.run));
    },
  });
  await rm(f.taskDir, { recursive: true });
  const archive = path.join(f.root, 'retained.farmrun');
  const exported = await exportRunsToBundle({
    farmslotRoot: f.root,
    profile: 'reference',
    runIds: [f.run.id],
    outputPath: archive,
  });
  assert.deepEqual(exported.manifest.missingData, undefined);
  const target = path.join(f.root, 'imported');
  const store = await openRunBundleStore({
    runsDir: path.join(target, '.runs'),
    home: path.join(target, 'home'),
    create: true,
  });
  const result = await importBundle({
    farmslotRoot: target,
    bundlePath: archive,
    mode: 'seed',
    retentionStore: store,
  });
  const imported: Run = JSON.parse(
    await readFile(path.join(store.runsDir, `${result.importedRunIds[0]}.json`), 'utf8'),
  );
  assert.notEqual(imported.id, f.run.id);
  assert.equal(imported.artifactBundle?.storeId, store.id);
  assert.notEqual(imported.artifactBundle?.storeId, captured.ref.storeId);
  assert.deepEqual(
    imported.importProvenance?.artifactBundleRefs?.[captured.ref.bundleDigest],
    imported.artifactBundle,
  );
  assert.ok(imported.artifactBundle);
  if (imported.taskFile) await rm(path.dirname(imported.taskFile), { recursive: true });
  const report = await resolveRunBundleEntry({
    store,
    ref: imported.artifactBundle,
    runId: imported.id,
    path: 'artifacts/report.html',
  });
  assert.equal(await readFile(report.path, 'utf8'), '<h1>Retained report</h1>');
});

test('export explicitly reports unretained data and never copies a live task as a fallback', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.store.runsDir, `${f.run.id}.json`), JSON.stringify(f.run));
  const result = await exportRunsToBundle({
    farmslotRoot: f.root,
    profile: 'reference',
    runIds: [f.run.id],
    outputPath: path.join(f.root, 'missing.farmrun'),
  });
  assert.deepEqual(result.manifest.missingData, [`retention-missing:${f.run.id}`]);
  assert.deepEqual(Object.keys(result.manifest.entries), [`runs/${f.run.id}.json`]);
});

test('metadata admission refuses exhausted capacity before work and releases the reservation on capture', async (t) => {
  const f = await fixture(t);
  const policy = {
    maxBundleBytes: 64_000,
    maxStoreBytes: 64_000,
    metadataReserveBytes: 4_000,
    mediaRetentionDays: 30,
  };
  const second = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
  await reserveRunBundleMetadata(f.store, f.run.id, policy);
  await reserveRunBundleMetadata(f.store, f.run.id, policy);
  await assert.rejects(reserveRunBundleMetadata(f.store, second, policy), /capacity is exhausted/);
  await materializeRunBundle(f.request);
  await reserveRunBundleMetadata(f.store, second, policy);
});

async function treeBytes(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) bytes += (await stat(path.join(entry.parentPath, entry.name))).size;
  return bytes;
}

test('admission charges a bundle its recorded bytes and measures only a bundle without a record', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const bundle = path.join(f.store.root, 'sha256', result.ref.bundleDigest);
  const usage = path.join(f.store.root, 'usage', `${result.ref.bundleDigest}.json`);
  const recorded = async () =>
    (JSON.parse(await readFile(usage, 'utf8')) as { bytes: number }).bytes;
  // Publish and the media repair that followed both kept the record exact.
  assert.equal(await recorded(), await treeBytes(bundle));
  // Admission reads the record instead of walking payloads, so bytes nothing recorded stay unseen.
  await writeFile(path.join(bundle, 'unrecorded.bin'), Buffer.alloc(60_000));
  const policy = {
    maxBundleBytes: 64_000,
    maxStoreBytes: 64_000,
    metadataReserveBytes: 4_000,
    mediaRetentionDays: 30,
  };
  const admitted = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
  await reserveRunBundleMetadata(f.store, admitted, policy);
  // Each reservation claims the whole metadata reserve; release it as a capture would.
  await rm(path.join(f.store.root, 'reservations', `${admitted}.json`));
  // A bundle without a record, e.g. one published before records existed, is measured once.
  await rm(usage);
  await assert.rejects(
    reserveRunBundleMetadata(f.store, 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', policy),
    /capacity is exhausted/,
  );
  assert.equal(await recorded(), await treeBytes(bundle));
});

test('a bundle retention has moved aside stays charged until archived, without a record', async (t) => {
  const f = await fixture(t);
  const aside = path.join(f.store.root, 'sha256', '.retention-0f1e2d3c');
  await mkdir(aside, { recursive: true });
  await writeFile(path.join(aside, 'payload.bin'), Buffer.alloc(60_000));
  const policy = {
    maxBundleBytes: 64_000,
    maxStoreBytes: 64_000,
    metadataReserveBytes: 4_000,
    mediaRetentionDays: 30,
  };
  await assert.rejects(
    reserveRunBundleMetadata(f.store, f.run.id, policy),
    /capacity is exhausted/,
  );
  await rm(aside, { recursive: true });
  await reserveRunBundleMetadata(f.store, f.run.id, policy);
});

test('a bundle retention has moved aside is charged its record, or measured if it has none', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const aside = path.join(f.store.root, 'sha256', '.retention-1a2b3c4d');
  await rename(path.join(f.store.root, 'sha256', result.ref.bundleDigest), aside);
  await writeFile(path.join(aside, 'unrecorded.bin'), Buffer.alloc(60_000));
  const policy = {
    maxBundleBytes: 64_000,
    maxStoreBytes: 64_000,
    metadataReserveBytes: 4_000,
    mediaRetentionDays: 30,
  };
  const admitted = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee';
  await reserveRunBundleMetadata(f.store, admitted, policy);
  // Moved aside without its record (archival stages the record too): measured on each read.
  await rm(path.join(f.store.root, 'reservations', `${admitted}.json`));
  await rm(path.join(aside, 'unrecorded.bin'));
  await rm(path.join(f.store.root, 'usage', `${result.ref.bundleDigest}.json`));
  await reserveRunBundleMetadata(f.store, 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee', policy);
  await rm(path.join(f.store.root, 'reservations', 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee.json'));
  await writeFile(path.join(aside, 'unrecorded.bin'), Buffer.alloc(60_000));
  // Staged bundles are not written to; this test grows one, so the cached charge is dropped.
  forgetRunBundleStoreChargeCache();
  await assert.rejects(
    reserveRunBundleMetadata(f.store, 'dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee', policy),
    RunBundleCapacityError,
  );
});

test('capacity usage reads store accounting under the store lock', async (t) => {
  const f = await fixture(t);
  let release!: () => void;
  let entered!: () => void;
  const holding = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const holder = withRunBundleStoreLock(f.store, async () => {
    entered();
    await new Promise<void>((done) => {
      release = done;
    });
  });
  await holding;
  let settled = false;
  const usage = runBundleAdmissionUsage(f.store, f.root).then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false, 'a usage read waits for the store lock');
  release();
  await holder;
  const { store, reservations, acquisition, total } = await usage;
  assert.equal(total, store + reservations + acquisition);
});

test('a repair re-derives a stale record from the manifest before charging restored media', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const bundle = path.join(f.store.root, 'sha256', result.ref.bundleDigest);
  const usage = path.join(f.store.root, 'usage', `${result.ref.bundleDigest}.json`);
  // As if a crash had left the record behind the payloads, with the video to restore again.
  await rm(path.join(bundle, `tasks/${result.ref.taskKey}/artifacts/capture.mp4`));
  await writeFile(usage, JSON.stringify({ bytes: 1 }));
  await materializeRunBundle(f.request);
  const { bytes } = JSON.parse(await readFile(usage, 'utf8')) as { bytes: number };
  assert.equal(bytes, await treeBytes(bundle));
});

test('a dead store lease is recovered and concurrent retries publish the same immutable capture', async (t) => {
  const f = await fixture(t);
  const lock = path.join(f.store.runsDir, 'bundle-store.lock');
  await mkdir(lock);
  const stale = new Date(Date.now() - 60_000);
  await utimes(lock, stale, stale);
  const captures = await Promise.all([
    materializeRunBundle(f.request),
    materializeRunBundle(f.request),
  ]);
  assert.deepEqual(captures[0]!.ref, captures[1]!.ref);
  assert.deepEqual(captures[0]!.manifest, captures[1]!.manifest);
});

test('GC removes committed retry intents with unreferenced bundles so explicit acquisition can repeat', async (t) => {
  const f = await fixture(t);
  const first = await materializeRunBundle(f.request);
  assert.ok((await collectRunBundleGarbage(f.store)).reclaimedBytes > 0);
  const repeated = await materializeRunBundle(f.request);
  assert.notEqual(repeated.ref.bundleDigest, first.ref.bundleDigest);
  const bundle = await readRetainedRunBundle(f.store, repeated.ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/report.html'), '<h1>Retained report</h1>');
});

test('GC retains an active prepared capture after a newer output advances the Run pointer', async (t) => {
  const f = await fixture(t);
  f.run.status = 'human-gating';
  const commit: MaterializeRunBundleRequest['commit'] = async (ref) => {
    f.run.artifactBundle = ref;
    await writeFile(path.join(f.store.runsDir, `${f.run.id}.json`), JSON.stringify(f.run));
  };
  const prepared = await materializeRunBundle({ ...f.request, commit });
  const output = await materializeRunBundle({
    ...f.request,
    captureKey: 'generation-1:new-output',
    manifestDigest: 'new-output',
    commit,
  });
  assert.notEqual(prepared.ref.bundleDigest, output.ref.bundleDigest);
  await collectRunBundleGarbage(f.store);
  const retained = await readRetainedRunBundle(f.store, prepared.ref, f.run.id);
  assert.equal(await retained.readText('artifacts/report.html'), '<h1>Retained report</h1>');

  // Once the run settles, unreferenced captures are eligible for collection again.
  f.run.status = 'done';
  await commit(output.ref, []);
  await collectRunBundleGarbage(f.store);
  await assert.rejects(readRetainedRunBundle(f.store, prepared.ref, f.run.id), { code: 'ENOENT' });
});

test("housekeeping selects an active run's superseded captures for archival but keeps its live ones", async (t) => {
  const f = await fixture(t);
  f.run.status = 'human-gating';
  const commit: MaterializeRunBundleRequest['commit'] = async (ref) => {
    f.run.artifactBundle = ref;
    await writeFile(path.join(f.store.runsDir, `${f.run.id}.json`), JSON.stringify(f.run));
  };
  const capture = (key: string) =>
    materializeRunBundle({ ...f.request, captureKey: key, manifestDigest: key, commit });
  const archivable = async () =>
    (await runBundleHousekeepingPaths(f.store))
      .filter((entry) => entry.store === 'run-bundles')
      .map((entry) => `${path.basename(entry.path)}:${entry.runId}`)
      .sort();
  // Captured before generations were recorded, then the run advanced: only the newest stays.
  const legacy = await capture('legacy:package');
  f.run.engineState = { generation: 1 };
  const superseded = await capture('generation-1:package');
  f.run.engineState = { generation: 2 };
  const prepared = await capture('generation-2:package');
  const output = await capture('generation-2:output');
  const owned = (...captures: Array<{ ref: RunArtifactBundleRef }>) =>
    captures.map((entry) => `${entry.ref.bundleDigest}:${f.run.id}`).sort();
  assert.deepEqual(await archivable(), owned(legacy, superseded));

  // A newer generation keeps only its own captures and the run's newest one.
  f.run.engineState = { generation: 3 };
  await commit(output.ref, []);
  assert.deepEqual(await archivable(), owned(legacy, superseded, prepared));

  // Interrupted archive staging is not a bundle, and archived captures take their intents along.
  await mkdir(path.join(f.store.root, 'sha256', `.retention-${'0'.repeat(8)}`));
  const selection = (await runBundleHousekeepingPaths(f.store)).filter(
    (entry) => entry.store === 'run-bundles' || entry.path.includes('bundle-intents'),
  );
  assert.equal(selection.filter((entry) => entry.store === 'bundle-intents').length, 3);
  // Each bundle follows its intents, so a host interrupted after the intents leaves only the
  // bundle, which the next pass selects again; a same-key capture starts over either way.
  for (const [index, entry] of selection.entries())
    if (entry.store === 'bundle-intents')
      assert.equal(
        selection.slice(index).some((later) => later.store === 'run-bundles'),
        true,
      );
  for (const entry of selection.filter((item) => item.store === 'bundle-intents'))
    await rm(entry.path, { force: true });
  assert.equal(
    (await runBundleHousekeepingPaths(f.store)).filter((entry) => entry.store === 'run-bundles')
      .length,
    3,
  );
  const recaptured = await capture('legacy:package');
  const bundle = await readRetainedRunBundle(f.store, recaptured.ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/report.html'), '<h1>Retained report</h1>');
});

test('an archived bundle takes its usage and availability records, and records a gone bundle left move in bounded passes', async (t) => {
  const f = await fixture(t);
  f.run.status = 'human-gating';
  const commit: MaterializeRunBundleRequest['commit'] = async (ref) => {
    f.run.artifactBundle = ref;
    await writeFile(path.join(f.store.runsDir, `${f.run.id}.json`), JSON.stringify(f.run));
  };
  const capture = (key: string) =>
    materializeRunBundle({ ...f.request, captureKey: key, manifestDigest: key, commit });
  const superseded = await capture('legacy:package');
  f.run.engineState = { generation: 1 };
  const live = await capture('generation-1:package');
  const records = (digest: string) =>
    ['usage', 'availability'].map((dir) => path.join(f.store.root, dir, `${digest}.json`));
  for (const digest of [superseded.ref.bundleDigest, live.ref.bundleDigest])
    await writeFile(records(digest)[1], JSON.stringify({ revision: 1, prunedPaths: [] }));
  // Before: archival moved only sha256/<digest>, so these stayed behind with no bundle.
  const gone = Array.from({ length: 201 }, (_, index) =>
    createHash('sha256').update(`gone-${index}`).digest('hex'),
  );
  for (const digest of gone) await writeFile(records(digest)[1], '{"revision":1,"prunedPaths":[]}');
  await writeFile(records(gone[0])[0], '{"bytes":1}');
  const now = Date.now();
  const selected = await runBundleHousekeepingPaths(f.store, now);

  const own = selected.filter((entry) => entry.runId === f.run.id);
  assert.deepEqual(
    own.filter((entry) => entry.store !== 'bundle-intents').map((entry) => entry.path),
    [
      path.join(f.store.root, 'sha256', superseded.ref.bundleDigest),
      ...records(superseded.ref.bundleDigest),
    ],
    'the directory, then its records',
  );
  assert.equal(
    selected.some((entry) => records(live.ref.bundleDigest).includes(entry.path)),
    false,
    "a live bundle's records stay",
  );
  const orphans = selected.filter((entry) => entry.runId !== f.run.id);
  assert.equal(orphans.length, 200, 'one pass moves a bounded share of the backlog');
  const key = `bundle-records-${new Date(now).toISOString().slice(0, 13).replace(/\D/gu, '')}`;
  for (const entry of orphans) {
    assert.equal(entry.store, 'bundle-records');
    assert.equal(entry.runId, key);
    assert.ok(gone.includes(path.basename(entry.path, '.json')));
  }
  // Garbage collection deletes an unreferenced bundle together with both of its records.
  await collectRunBundleGarbage(f.store);
  for (const record of records(superseded.ref.bundleDigest))
    await assert.rejects(stat(record), { code: 'ENOENT' });
  await stat(records(live.ref.bundleDigest)[1]);
});

test('a charge read while a bundle and its usage record are staged for archive writes no record', async (t) => {
  const f = await fixture(t);
  const captured = await materializeRunBundle(f.request);
  const usage = path.join(f.store.root, 'usage', `${captured.ref.bundleDigest}.json`);
  // Archive staging renames the bundle and its records aside in one locked turn.
  await rename(
    path.join(f.store.root, 'sha256', captured.ref.bundleDigest),
    path.join(f.store.root, 'sha256', '.retention-staged'),
  );
  forgetRunBundleStoreChargeCache();
  const before = (await runBundleAdmissionUsage(f.store, f.root)).store;
  await rename(usage, path.join(f.store.root, 'usage', '.retention-staged'));
  forgetRunBundleStoreChargeCache();
  const staged = (await runBundleAdmissionUsage(f.store, f.root)).store;
  await assert.rejects(stat(usage), { code: 'ENOENT' }, 'no orphan usage record');
  // Measured from its files, the staged bundle charges exactly what its record said.
  assert.equal(staged, before, 'the staged bundle is still charged until it leaves');
});

test('a cached manifest cannot hide loss of the retained bundle directory', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const bundle = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  await rm(bundle.directory, { recursive: true });
  await assert.rejects(readRetainedRunBundle(f.store, result.ref, f.run.id), { code: 'ENOENT' });
  await assert.rejects(readRunBundleAvailability(f.store, result.ref, f.run.id), {
    code: 'ENOENT',
  });
});

test('a full disk during media transfer never records availability or loses the retained report', async (t) => {
  const f = await fixture(t);
  const fullDisk = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  await assert.rejects(
    materializeRunBundle({
      ...f.request,
      acquireMedia: async () => {
        throw fullDisk;
      },
    }),
    fullDisk,
  );
  const ref = f.refs[0]!;
  await assert.rejects(
    readFile(path.join(f.store.root, 'availability', `${ref.bundleDigest}.json`)),
    {
      code: 'ENOENT',
    },
  );
  await collectRunBundleGarbage(f.store);
  const bundle = await readRetainedRunBundle(f.store, ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/report.html'), '<h1>Retained report</h1>');
});

test('media completion verifies the published manifest before recording availability', async (t) => {
  const f = await fixture(t);
  const video = await readFile(path.join(f.taskDir, 'artifacts/capture.mp4'));
  await assert.rejects(
    materializeRunBundle({
      ...f.request,
      acquireMedia: async (_artifact, destination) => {
        await writeFile(destination, video);
        const ref = f.refs[0]!;
        await rm(path.join(f.store.root, 'sha256', ref.bundleDigest, 'manifest.json'));
        return { sha256: createHash('sha256').update(video).digest('hex'), bytes: video.length };
      },
    }),
    { code: 'ENOENT' },
  );
  assert.equal(f.refs.length, 1);
  await assert.rejects(
    readFile(path.join(f.store.root, 'availability', `${f.refs[0]!.bundleDigest}.json`)),
    { code: 'ENOENT' },
  );
});

test('archived run references retain reports beyond media expiry without source files', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const archive = path.join(f.store.runsDir, 'archive');
  await mkdir(archive, { recursive: true });
  await writeFile(
    path.join(archive, `${f.run.id}.json`),
    JSON.stringify({ ...f.run, artifactBundle: result.ref }),
  );
  await rm(f.taskDir, { recursive: true });
  await collectRunBundleGarbage(f.store, undefined, Date.now() + 31 * 86_400_000);
  const retained = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  assert.equal(await retained.readText('artifacts/report.html'), '<h1>Retained report</h1>');
  assert.equal(retained.manifest.bundleId, result.manifest.bundleId);
});

test('a missing inventoried payload keeps its expected identity and can be restored on retry', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const first = await materializeRunBundle(f.request);
  assert.ok(first.missingData.includes('missing:artifacts/capture.mp4'));
  assert.ok(first.manifest.entries[`tasks/${f.run.id}/artifacts/capture.mp4`]);
  await writeFile(path.join(f.taskDir, 'artifacts/capture.mp4'), 'video bytes');
  const restored = await materializeRunBundle(f.request);
  assert.deepEqual(restored.ref, first.ref);
  assert.deepEqual(restored.missingData, []);
  const bundle = await readRetainedRunBundle(f.store, restored.ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/capture.mp4'), 'video bytes');
});

test('a missing gateway-written payload is restored from its own directory on retry', async (t) => {
  const f = await fixture(t);
  const gatewayDir = path.join(f.root, 'gateway-task');
  await mkdir(path.join(gatewayDir, 'artifacts'), { recursive: true });
  const body = 'diff --git a/f b/f\n';
  const diff: ArtifactRef = {
    path: 'artifacts/package.diff',
    purpose: 'diff',
    sha256: createHash('sha256').update(body).digest('hex'),
    sizeBytes: Buffer.byteLength(body),
  };
  const request = {
    ...f.request,
    artifacts: [...f.artifacts, diff],
    gatewayFiles: { taskDir: gatewayDir, paths: [diff.path] },
  };
  const first = await materializeRunBundle(request);
  assert.ok(first.missingData.includes(`missing:${diff.path}`));
  await writeFile(path.join(gatewayDir, diff.path), body);
  await writeFile(path.join(f.taskDir, diff.path), 'stale source copy');
  const restored = await materializeRunBundle(request);
  assert.deepEqual(restored.ref, first.ref);
  assert.deepEqual(restored.missingData, []);
  const bundle = await readRetainedRunBundle(f.store, restored.ref, f.run.id);
  assert.equal(await bundle.readText(diff.path), body);
});

test('GC releases terminal and deleted run reservations while retaining active admission', async (t) => {
  const f = await fixture(t);
  const active = { ...f.run, status: 'created' as const };
  await writeFile(path.join(f.store.runsDir, `${active.id}.json`), JSON.stringify(active));
  await reserveRunBundleMetadata(f.store, active.id);
  await reserveRunBundleMetadata(f.store, 'terminal-run');
  await reserveRunBundleMetadata(f.store, 'deleted-run');
  await writeFile(
    path.join(f.store.runsDir, 'terminal-run.json'),
    JSON.stringify({ ...f.run, id: 'terminal-run', status: 'cancelled' }),
  );
  await collectRunBundleGarbage(f.store);
  assert.deepEqual(await readdir(path.join(f.store.root, 'reservations')), [`${active.id}.json`]);
});

test('GC keeps unarchived failed run reservations with or without resources', async (t) => {
  const f = await fixture(t);
  const held: Run = {
    ...f.run,
    id: 'held-run',
    status: 'failed',
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  };
  await writeFile(path.join(f.store.runsDir, 'held-run.json'), JSON.stringify(held));
  await writeFile(
    path.join(f.store.runsDir, 'settled-run.json'),
    JSON.stringify({ ...f.run, id: 'settled-run', status: 'failed' }),
  );
  await reserveRunBundleMetadata(f.store, 'held-run');
  await reserveRunBundleMetadata(f.store, 'settled-run');
  await collectRunBundleGarbage(f.store);
  assert.deepEqual((await readdir(path.join(f.store.root, 'reservations'))).sort(), [
    'held-run.json',
    'settled-run.json',
  ]);
});

test('GC releases the reservation of a refused completion once it is archived', async (t) => {
  const f = await fixture(t);
  const archived: Run = {
    ...f.run,
    id: 'archived-held-run',
    status: 'failed',
    archivedAt: new Date().toISOString(),
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  };
  await mkdir(path.join(f.store.runsDir, 'archive'), { recursive: true });
  await writeFile(
    path.join(f.store.runsDir, 'archive', 'archived-held-run.json'),
    JSON.stringify(archived),
  );
  await reserveRunBundleMetadata(f.store, 'archived-held-run');
  await collectRunBundleGarbage(f.store);
  assert.deepEqual(await readdir(path.join(f.store.root, 'reservations')), []);
});

test('an unresolved imported decision pins its target-owned payload through its original digest alias', async (t) => {
  const f = await fixture(t);
  const result = await materializeRunBundle(f.request);
  const sourceRef = { ...result.ref, storeId: 'source-store', bundleDigest: 'f'.repeat(64) };
  const imported: Run = {
    ...f.run,
    importProvenance: {
      importedFromRunId: f.run.id,
      importedAt: f.run.createdAt,
      mode: 'mirror',
      artifactBundleRefs: { [sourceRef.bundleDigest]: result.ref },
    },
    decisions: [
      {
        id: 'review',
        type: 'engine_output_review',
        title: 'Review',
        description: '',
        actions: [],
        createdAt: f.run.createdAt,
        payload: {
          kind: 'output-review',
          manifestDigest: 'original-inventory',
          reportPath: 'artifacts/report.html',
          artifactBundle: sourceRef,
        },
      },
    ],
  };
  await writeFile(path.join(f.store.runsDir, `${imported.id}.json`), JSON.stringify(imported));
  assert.equal(
    (await collectRunBundleGarbage(f.store, undefined, Date.now() + 31 * 86_400_000))
      .reclaimedBytes,
    0,
  );
  const bundle = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/capture.mp4'), 'video bytes');
});

for (const archived of [false, true]) {
  for (const receipt of ['approval', 'attestation', 'none'] as const) {
    test(`retired ${receipt} capture retention in ${archived ? 'archived' : 'current'} records`, async (t) => {
      const f = await fixture(t);
      const result = await materializeRunBundle(f.request);
      // Imported history keeps the source identity; retention must pin the target-owned bytes.
      const sourceRef = { ...result.ref, storeId: 'source-store', bundleDigest: 'f'.repeat(64) };
      f.run.importProvenance = {
        importedFromRunId: f.run.id,
        importedAt: f.run.createdAt,
        mode: 'mirror',
        artifactBundleRefs: { [sourceRef.bundleDigest]: result.ref },
      };
      const retired: RunDecision = {
        id: 'retired-gate',
        type: 'engine_human_gate',
        title: 'Publish',
        description: '',
        actions: [],
        createdAt: f.run.createdAt,
        resolvedAt: f.run.updatedAt,
        resolvedAction: 'approve-publish',
        payload: {
          kind: 'ready',
          branch: 'fix/retention',
          prNumber: null,
          repo: null,
          workerReport: '',
          diffStat: { files: 1, additions: 1, deletions: 0 },
          prPackage: {
            id: 'package',
            packageHash: 'package-hash',
            artifactPath: 'artifacts/pr-package.json',
            branch: 'fix/retention',
            diffStat: { files: 1, additions: 1, deletions: 0 },
            draftTitle: 'Fix',
            draftBody: '',
            reviewArtifactIds: [],
            gatePolicy: {
              owner: 'human',
              dispatchMode: 'interactive',
              publishAuthority: 'human',
              reason: 'Approval required',
            },
            publicationTarget: 'ready',
            publicationStatus: 'not_published',
            createdAt: f.run.createdAt,
            artifactBundle: sourceRef,
          },
        },
      };
      if (receipt === 'approval')
        retired.publicationApproval = {
          principalId: 'operator',
          displayName: 'Operator',
          subjectKind: 'person',
          packageHash: 'package-hash',
          visualJudgmentReceiptIds: [],
          claimOverrideReceiptIds: [],
          approvedAt: f.run.updatedAt,
        };
      if (receipt === 'attestation')
        retired.evidenceAttestation = {
          schemaVersion: 1,
          runId: f.run.id,
          decisionId: retired.id,
          packageHash: 'package-hash',
          selectedEvidenceKeys: [],
          approver: {
            principalId: 'operator',
            displayName: 'Operator',
            credentialId: 'credential',
          },
          reason: 'Inspected the retained recording.',
          approvedAt: f.run.updatedAt,
          waivedReasons: [],
        };
      const recordDir = archived ? path.join(f.store.runsDir, 'archive') : f.store.runsDir;
      await mkdir(recordDir, { recursive: true });
      const record = path.join(recordDir, `${f.run.id}.json`);
      await writeFile(record, JSON.stringify({ ...f.run, decisionHistoryCount: 1 }));
      appendDecisionHistoryFile(decisionHistoryFile(record), [retired]);
      const now = Date.now() + 31 * 86_400_000;
      const selected = await runBundleHousekeepingPaths(f.store, now);
      assert.equal(
        selected.some((entry) => entry.store === 'run-bundles'),
        receipt === 'none',
      );
      await collectRunBundleGarbage(f.store, undefined, now);
      if (receipt === 'none') {
        await assert.rejects(readRetainedRunBundle(f.store, result.ref, f.run.id), {
          code: 'ENOENT',
        });
      } else {
        const bundle = await readRetainedRunBundle(f.store, result.ref, f.run.id);
        assert.equal(await bundle.readText('artifacts/capture.mp4'), 'video bytes');
      }
    });
  }
}

test('near-full storage commits the report before media admission and fills the same capture after capacity recovery', async (t) => {
  const f = await fixture(t);
  const bytes = Buffer.alloc(90_000, 7);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const filler = path.join(f.store.root, 'retained-fixture-filler');
  await writeFile(filler, Buffer.alloc(100_000));
  let transfers = 0;
  let commits = 0;
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    policy: {
      maxBundleBytes: 200_000,
      maxStoreBytes: 180_000,
      metadataReserveBytes: 32_000,
      mediaRetentionDays: 30,
    },
    artifacts: [
      f.artifacts[0]!,
      {
        path: 'artifacts/capture.mp4',
        purpose: 'video',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.length,
      },
    ],
    acquireMedia: async (_artifact, destination, maximum) => {
      assert.ok(commits > 0, 'the report reference commits before media transport');
      assert.ok(maximum >= bytes.length);
      transfers++;
      await writeFile(destination, bytes);
      return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
    },
    commit: async (ref) => {
      commits++;
      const bundle = await readRetainedRunBundle(f.store, ref, f.run.id);
      assert.equal(await bundle.readText('artifacts/report.html'), '<h1>Retained report</h1>');
    },
  };
  const partial = await materializeRunBundle(request);
  assert.equal(transfers, 0, 'an unaffordable video never enters gateway staging');
  assert.ok(partial.missingData.includes('media-capacity:artifacts/capture.mp4'));
  const interrupted = path.join(f.store.root, 'staging', partial.ref.bundleDigest);
  await mkdir(interrupted, { recursive: true });
  await writeFile(path.join(interrupted, 'abandoned.part'), Buffer.alloc(100_000));
  await rm(filler);
  const repaired = await materializeRunBundle(request);
  assert.deepEqual(repaired.ref, partial.ref);
  assert.deepEqual(repaired.missingData, []);
  assert.equal(transfers, 1);
});

test('media that outgrew its captured size is recorded as changed without failing the capture', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const result = await materializeRunBundle({
    ...f.request,
    acquireMedia: async () => {
      throw Object.assign(new Error('File copy exceeds its admitted byte capacity.'), {
        code: 'EFBIG',
      });
    },
  });
  assert.ok(result.missingData.includes('changed:artifacts/capture.mp4'));
  const bundle = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  assert.equal(await bundle.readText('artifacts/report.html'), '<h1>Retained report</h1>');
});

test('acquisition media under FARMSLOT_PROJECTS_DIR is charged like the default projects dir', async (t) => {
  const f = await fixture(t);
  const projects = await mkdtemp(path.join(tmpdir(), 'retained-projects-'));
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = projects;
  t.after(async () => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
    await rm(projects, { recursive: true, force: true });
  });
  const historical = path.join(projects, 'demo/tasks/qa/deleted-run/artifacts/unique.mp4');
  await mkdir(path.dirname(historical), { recursive: true });
  await writeFile(historical, Buffer.alloc(800_000, 1));
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(250_000, 2);
  let transfers = 0;
  const result = await materializeRunBundle({
    ...f.request,
    policy: {
      maxStoreBytes: 1_000_000,
      maxBundleBytes: 500_000,
      metadataReserveBytes: 50_000,
      mediaRetentionDays: 30,
    },
    artifacts: [
      f.artifacts[0]!,
      {
        path: 'artifacts/capture.mp4',
        purpose: 'video',
        sha256: createHash('sha256').update(video).digest('hex'),
        sizeBytes: video.length,
      },
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      await writeFile(destination, video);
      return { sha256: createHash('sha256').update(video).digest('hex'), bytes: video.length };
    },
  });
  assert.equal(transfers, 0);
  assert.ok(result.missingData.includes('media-capacity:artifacts/capture.mp4'));
});

test('a recapture copies media the run already retained instead of fetching it from the slot', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(120_000, 3);
  const digest = createHash('sha256').update(video).digest('hex');
  let transfers = 0;
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    artifacts: [
      f.artifacts[0]!,
      { path: 'artifacts/capture.mp4', purpose: 'video', sha256: digest, sizeBytes: video.length },
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      await writeFile(destination, video);
      return { sha256: digest, bytes: video.length };
    },
  };
  const first = await materializeRunBundle(request);
  assert.equal(transfers, 1);
  const second = await materializeRunBundle({
    ...request,
    run: { ...f.run, artifactBundle: first.ref },
    captureKey: 'generation-2:original-inventory',
  });
  assert.notEqual(second.ref.bundleDigest, first.ref.bundleDigest);
  assert.equal(transfers, 1, 'the recapture reused the retained video');
  assert.deepEqual(second.missingData, []);
  const video2 = await resolveRunBundleEntry({
    store: f.store,
    ref: second.ref,
    runId: f.run.id,
    path: 'artifacts/capture.mp4',
  });
  assert.deepEqual(await readFile(video2.path), video);
});

test('a later bundle that deferred the media does not hide an earlier stored copy', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(120_000, 4);
  const digest = createHash('sha256').update(video).digest('hex');
  let transfers = 0;
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    artifacts: [
      f.artifacts[0]!,
      { path: 'artifacts/capture.mp4', purpose: 'video', sha256: digest, sizeBytes: video.length },
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      await writeFile(destination, video);
      return { sha256: digest, bytes: video.length };
    },
  };
  const stored = await materializeRunBundle(request);
  // Quota-deferred: the manifest lists the video but the bundle never stored it.
  const deferred = await materializeRunBundle({
    ...request,
    captureKey: 'generation-2:original-inventory',
    policy: {
      maxBundleBytes: 60_000,
      maxStoreBytes: 1_000_000,
      metadataReserveBytes: 4_000,
      mediaRetentionDays: 30,
    },
  });
  assert.ok(deferred.missingData.includes('media-capacity:artifacts/capture.mp4'));
  assert.equal(transfers, 1);
  const output = (ref: RunArtifactBundleRef) => ({
    artifactBundle: ref,
    capturedAt: f.run.createdAt,
    workerFinished: true,
    artifactManifest: [...request.artifacts],
    manifestDigest: 'original-inventory',
  });
  // The deferred bundle is looked up first; its listed-but-absent video is skipped.
  await materializeRunBundle({
    ...request,
    run: { ...f.run, artifactBundle: deferred.ref, output: output(stored.ref) },
    captureKey: 'generation-3:original-inventory',
  });
  assert.equal(transfers, 1, 'the stored copy was used, not the slot');
  // A referenced bundle that has left the store (no manifest, nothing cached) is skipped too.
  const archived = { ...stored.ref, bundleDigest: 'f'.repeat(64) };
  await materializeRunBundle({
    ...request,
    run: { ...f.run, artifactBundle: archived, output: output(stored.ref) },
    captureKey: 'generation-4:original-inventory',
  });
  assert.equal(transfers, 1, 'an archived candidate falls through to the next copy');
  // Once capacity recovers, a repair stores the deferred video in that same bundle; its
  // manifest still lists it as deferred, and a later recapture uses it all the same.
  await materializeRunBundle({ ...request, captureKey: 'generation-2:original-inventory' });
  assert.equal(transfers, 2);
  await materializeRunBundle({
    ...request,
    run: { ...f.run, artifactBundle: deferred.ref },
    captureKey: 'generation-5:original-inventory',
  });
  assert.equal(transfers, 2, 'the repaired copy in the deferred bundle was used');
});

test('a projects dir inside the root sandbox is charged once', async (t) => {
  const f = await fixture(t);
  const projects = path.join(f.root, '.sandbox/electron/projects');
  const previous = process.env.FARMSLOT_PROJECTS_DIR;
  process.env.FARMSLOT_PROJECTS_DIR = projects;
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_PROJECTS_DIR;
    else process.env.FARMSLOT_PROJECTS_DIR = previous;
  });
  const historical = path.join(projects, 'demo/tasks/qa/deleted-run/artifacts/unique.mp4');
  await mkdir(path.dirname(historical), { recursive: true });
  await writeFile(historical, Buffer.alloc(400_000, 1));
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(250_000, 2);
  let transfers = 0;
  const result = await materializeRunBundle({
    ...f.request,
    policy: {
      maxStoreBytes: 1_000_000,
      maxBundleBytes: 500_000,
      metadataReserveBytes: 50_000,
      mediaRetentionDays: 30,
    },
    artifacts: [
      f.artifacts[0]!,
      {
        path: 'artifacts/capture.mp4',
        purpose: 'video',
        sha256: createHash('sha256').update(video).digest('hex'),
        sizeBytes: video.length,
      },
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      await writeFile(destination, video);
      return { sha256: createHash('sha256').update(video).digest('hex'), bytes: video.length };
    },
  });
  // Charged twice, 800 KB of 1 MB would defer the video; charged once, it fits.
  assert.equal(transfers, 1);
  assert.deepEqual(result.missingData, []);
});

test('preserved acquisition media from another deleted run remains charged before new transport', async (t) => {
  const f = await fixture(t);
  const historical = path.join(f.root, 'projects/demo/tasks/qa/deleted-run/artifacts/unique.mp4');
  await mkdir(path.dirname(historical), { recursive: true });
  await writeFile(historical, Buffer.alloc(800_000, 1));
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(250_000, 2);
  let transfers = 0;
  const result = await materializeRunBundle({
    ...f.request,
    policy: {
      maxStoreBytes: 1_000_000,
      maxBundleBytes: 500_000,
      metadataReserveBytes: 50_000,
      mediaRetentionDays: 30,
    },
    artifacts: [
      f.artifacts[0]!,
      {
        path: 'artifacts/capture.mp4',
        purpose: 'video',
        sha256: createHash('sha256').update(video).digest('hex'),
        sizeBytes: video.length,
      },
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      await writeFile(destination, video);
      return { sha256: createHash('sha256').update(video).digest('hex'), bytes: video.length };
    },
  });
  assert.equal(transfers, 0);
  assert.ok(result.missingData.includes('media-capacity:artifacts/capture.mp4'));
  assert.equal((await readFile(historical)).length, 800_000);
  const retained = await readRetainedRunBundle(f.store, result.ref, f.run.id);
  assert.equal(await retained.readText('artifacts/report.html'), '<h1>Retained report</h1>');
});

test('an in-flight media transfer reserves its ceiling without holding global admission or GC', async (t) => {
  const f = await fixture(t);
  await rm(path.join(f.taskDir, 'artifacts/capture.mp4'));
  const video = Buffer.alloc(25_000, 3);
  let transfers = 0;
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const capture = materializeRunBundle({
    ...f.request,
    artifacts: [
      f.artifacts[0]!,
      ...['capture.mp4', 'second.mp4', 'third.mp4'].map(
        (name): ArtifactRef => ({
          path: `artifacts/${name}`,
          purpose: 'video',
          sha256: createHash('sha256').update(video).digest('hex'),
          sizeBytes: video.length,
        }),
      ),
    ],
    acquireMedia: async (_artifact, destination) => {
      transfers++;
      enter();
      await held;
      await writeFile(destination, video);
      return { sha256: createHash('sha256').update(video).digest('hex'), bytes: video.length };
    },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entered,
      capture.then(() => {
        throw new Error('capture never requested its media');
      }),
    ]);
    const admission = async () => {
      await reserveRunBundleMetadata(f.store, 'other-run', undefined, f.root);
      await collectRunBundleGarbage(f.store);
    };
    await Promise.race([
      admission(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('bulk transfer blocked global admission')),
          1500,
        );
      }),
    ]);
    const report = await readRetainedRunBundle(f.store, f.refs[0]!, f.run.id);
    assert.equal(await report.readText('artifacts/report.html'), '<h1>Retained report</h1>');
  } finally {
    clearTimeout(timeout);
    release();
    await capture;
  }
  assert.equal(transfers, 3);
});

test('GC preserves a historical capture while its missing media is being repaired', async (t) => {
  const f = await fixture(t);
  const old = new Date(Date.now() - 2 * 86_400_000);
  t.mock.timers.enable({ apis: ['Date'], now: old.getTime() });
  const original = await materializeRunBundle(f.request);
  t.mock.timers.reset();
  await writeFile(
    path.join(f.store.runsDir, `${f.run.id}.json`),
    JSON.stringify({ ...f.run, artifactBundle: original.ref }),
  );
  const payload = await resolveRunBundleEntry({
    store: f.store,
    ref: original.ref,
    runId: f.run.id,
    path: 'artifacts/capture.mp4',
  });
  await rm(payload.path);
  const [name] = await readdir(path.join(f.store.runsDir, 'bundle-intents'));
  assert.ok(name);
  const intent = path.join(f.store.runsDir, 'bundle-intents', name);
  const repaired = await materializeRunBundle({
    ...f.request,
    existingRef: original.ref,
    acquireMedia: async (_artifact, destination) => {
      // Exercise lease ownership too, independently of a fresh retry's intent timestamp.
      await utimes(intent, old, old);
      await collectRunBundleGarbage(f.store);
      await writeFile(destination, 'video bytes');
      return {
        sha256: createHash('sha256').update('video bytes').digest('hex'),
        bytes: Buffer.byteLength('video bytes'),
      };
    },
  });
  assert.deepEqual(repaired.ref, original.ref);
  assert.deepEqual(repaired.missingData, []);
  assert.equal(await readFile(payload.path, 'utf8'), 'video bytes');
});

test('a settled task dir is charged its kept footprint and only live task dirs are walked', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, 'projects/demo/tasks/qa/ended');
  await mkdir(path.join(settledDir, 'artifacts'), { recursive: true });
  for (const name of ['a', 'b', 'c'])
    await writeFile(path.join(settledDir, 'artifacts', name), Buffer.alloc(1000));
  let token = 'ended@1';
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) => (directory === settledDir ? token : undefined),
  };
  const first = (await materializeRunBundle(request)).acquisitionScan;
  assert.equal(first.settledDirs, 0, 'measured the first time');
  const second = (await materializeRunBundle(request)).acquisitionScan;
  assert.equal(second.settledDirs, 1);
  assert.equal(second.fileCount, first.fileCount - 3, 'the settled dir is not walked again');
  assert.equal(second.bytes, first.bytes);
  await writeFile(path.join(f.taskDir, 'artifacts/new.bin'), Buffer.alloc(500));
  assert.equal(
    (await materializeRunBundle(request)).acquisitionScan.bytes,
    first.bytes + 500,
    'a live dir is charged as it is now',
  );
  await writeFile(path.join(settledDir, 'artifacts/d'), Buffer.alloc(2000));
  token = 'ended@2';
  const remeasured = (await materializeRunBundle(request)).acquisitionScan;
  assert.equal(remeasured.settledDirs, 0, 'a new token measures it again');
  assert.equal(remeasured.bytes, first.bytes + 2500);
  const kept = JSON.parse(
    await readFile(path.join(f.store.root, 'usage', 'acquisition', 'footprints.json'), 'utf8'),
  ) as { dirs: Record<string, unknown> };
  assert.deepEqual(kept.dirs, { [settledDir]: { token: 'ended@2', bytes: 5000 } });
});

test('kept footprints load from the store, and a dir that goes live or is removed drops its own', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, 'projects/demo/tasks/qa/ended');
  await mkdir(settledDir, { recursive: true });
  await writeFile(path.join(settledDir, 'TASK.md'), Buffer.alloc(1000));
  const file = path.join(f.store.root, 'usage', 'acquisition', 'footprints.json');
  await mkdir(path.dirname(file), { recursive: true });
  // Kept by an earlier gateway process.
  await writeFile(
    file,
    JSON.stringify({ v: 1, dirs: { [settledDir]: { token: 'ended@1', bytes: 7777 } } }),
  );
  let token: string | undefined = 'ended@1';
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) => (directory === settledDir ? token : undefined),
  };
  const loaded = (await materializeRunBundle(request)).acquisitionScan;
  const walked = (await materializeRunBundle(f.request)).acquisitionScan;
  assert.equal(loaded.settledDirs, 1);
  assert.equal(walked.settledDirs, 0, 'no classifier walks every dir');
  assert.equal(loaded.bytes - 7777, walked.bytes - 1000, 'the kept footprint is charged');
  const keptDirs = async () =>
    Object.keys((JSON.parse(await readFile(file, 'utf8')) as { dirs: object }).dirs);
  token = undefined;
  await materializeRunBundle(request);
  assert.deepEqual(await keptDirs(), [], 'a live dir keeps no footprint');
  token = 'ended@1';
  await materializeRunBundle(request);
  assert.deepEqual(await keptDirs(), [settledDir]);
  await rm(settledDir, { recursive: true });
  await materializeRunBundle(request);
  assert.deepEqual(await keptDirs(), [], 'a removed dir keeps no footprint');
});

test('an unreadable footprint file only costs one walk of each settled dir', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, 'projects/demo/tasks/qa/ended');
  await mkdir(settledDir, { recursive: true });
  await writeFile(path.join(settledDir, 'TASK.md'), 'task');
  const file = path.join(f.store.root, 'usage', 'acquisition', 'footprints.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{"v":1,"dirs":');
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) =>
      directory === settledDir ? 'ended@1' : undefined,
  };
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 0);
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 1);
});

test('a failed footprint read is retried by the next scan, and the kept file is not charged as store', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, 'projects/demo/tasks/qa/ended');
  await mkdir(settledDir, { recursive: true });
  await writeFile(path.join(settledDir, 'TASK.md'), 'task');
  const file = path.join(f.store.root, 'usage', 'acquisition', 'footprints.json');
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) =>
      directory === settledDir ? 'ended@1' : undefined,
  };
  // A directory where the file goes fails the read with EISDIR, like a transient EIO.
  await mkdir(file, { recursive: true });
  await assert.rejects(materializeRunBundle(request), /EISDIR/);
  await rm(file, { recursive: true });
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 0);
  const { store } = await runBundleAdmissionUsage(f.store, f.root);
  assert.ok((await stat(file)).size > 0);
  await rm(file);
  assert.equal((await runBundleAdmissionUsage(f.store, f.root)).store, store);
});

test('settled task dirs under .sandbox are kept, and a forgotten footprint is measured again', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, '.sandbox/demo/tasks/qa/ended');
  await mkdir(settledDir, { recursive: true });
  await writeFile(path.join(settledDir, 'TASK.md'), Buffer.alloc(300));
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) =>
      directory === settledDir ? 'ended@1' : undefined,
  };
  await materializeRunBundle(request);
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 1);
  await writeFile(path.join(settledDir, 'more.bin'), Buffer.alloc(700));
  await forgetAcquisitionFootprints(f.store, [settledDir]);
  const kept = JSON.parse(
    await readFile(path.join(f.store.root, 'usage', 'acquisition', 'footprints.json'), 'utf8'),
  ) as { dirs: object };
  assert.deepEqual(kept.dirs, {}, 'forgetting persists at once');
  const remeasured = (await materializeRunBundle(request)).acquisitionScan;
  assert.equal(remeasured.settledDirs, 0);
  assert.equal((await materializeRunBundle(request)).acquisitionScan.bytes, remeasured.bytes);
});

test('a measurement whose token changed during its walk is not kept', async (t) => {
  const f = await fixture(t);
  const settledDir = path.join(f.root, 'projects/demo/tasks/qa/released');
  await mkdir(settledDir, { recursive: true });
  await writeFile(path.join(settledDir, 'TASK.md'), 'task');
  // As if a slot release began (and maybe ended) while the first walk was under way.
  let calls = 0;
  const request: MaterializeRunBundleRequest = {
    ...f.request,
    acquisitionTaskDirs: async () => (directory) =>
      directory === settledDir ? (calls++ === 0 ? 'unowned' : 'unowned #w1') : undefined,
  };
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 0);
  assert.equal(
    (await materializeRunBundle(request)).acquisitionScan.settledDirs,
    0,
    'nothing was kept from the spanning walk',
  );
  assert.equal((await materializeRunBundle(request)).acquisitionScan.settledDirs, 1);
});

test('housekeeping parses a settled run record once, and again only after it changes', async (t) => {
  const f = await fixture(t);
  const recordPath = path.join(f.store.runsDir, `${f.run.id}.json`);
  f.run.status = 'human-gating';
  const commit: MaterializeRunBundleRequest['commit'] = async (ref) => {
    f.run.artifactBundle = ref;
    await writeFile(recordPath, JSON.stringify(f.run));
  };
  const capture = (key: string) =>
    materializeRunBundle({ ...f.request, captureKey: key, manifestDigest: key, commit });
  const legacy = await capture('legacy:package');
  f.run.engineState = { generation: 1 };
  const first = await capture('generation-1:package');

  const originalReadFile = fsp.readFile;
  let reads = 0;
  const mocked = t.mock.method(fsp, 'readFile', (...args: Parameters<typeof originalReadFile>) => {
    if (String(args[0]) === recordPath) reads += 1;
    return originalReadFile(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const pass = async () => {
    reads = 0;
    const selected = (await runBundleHousekeepingPaths(f.store))
      .filter((entry) => entry.store === 'run-bundles')
      .map((entry) => path.basename(entry.path))
      .sort();
    return { reads, selected };
  };
  const settle = () => {
    const settledAt = Date.now() + 10_000;
    return t.mock.method(Date, 'now', () => settledAt);
  };

  // Just written: a coarse-timestamp filesystem could hide the next write, so every pass parses.
  assert.deepEqual(await pass(), { reads: 1, selected: [legacy.ref.bundleDigest] });
  assert.equal((await pass()).reads, 1);
  // Settled: parsed once more, since the earlier reads were racy, then served from the cache.
  let clock = settle();
  assert.deepEqual(await pass(), { reads: 1, selected: [legacy.ref.bundleDigest] });
  assert.deepEqual(await pass(), { reads: 0, selected: [legacy.ref.bundleDigest] });
  clock.mock.restore();

  // A changed record is parsed again and its references count at once.
  f.run.engineState = { generation: 2 };
  const newest = await capture('generation-2:package');
  clock = settle();
  const superseded = [legacy.ref.bundleDigest, first.ref.bundleDigest].sort();
  assert.deepEqual(await pass(), { reads: 1, selected: superseded });
  assert.deepEqual(await pass(), { reads: 0, selected: superseded });
  clock.mock.restore();

  appendDecisionHistoryFile(decisionHistoryFile(recordPath), [
    {
      id: 'retired',
      type: 'engine_human_gate',
      title: 'Audit',
      description: '',
      actions: [],
      createdAt: f.run.createdAt,
    },
  ]);
  assert.equal((await pass()).reads, 1, 'a new journal invalidates the entry');
  assert.equal((await pass()).reads, 1, 'a racy journal is never trusted');
  clock = settle();
  assert.equal((await pass()).reads, 1);
  assert.equal((await pass()).reads, 0);
  await rm(recordPath);
  const removed = await pass();
  assert.equal(removed.reads, 0, 'a removed record is not read');
  assert(
    removed.selected.includes(newest.ref.bundleDigest),
    'its former bundle is no longer referenced',
  );
  await writeFile(recordPath, JSON.stringify(f.run));
  assert.equal((await pass()).reads, 1, 'a recreated record is read');
  clock.mock.restore();
});

test('expiry after media admission removes the copied payload and its charged reservation', async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const acquire = lockfile.lock;
  let expireCommit = false;
  let stage: string | undefined;
  let destination: string | undefined;
  t.mock.method(lockfile, 'lock', async (file: string, options?: LockOptions) => {
    const release = await acquire(file, options);
    if (expireCommit) {
      now += 60_001;
      expireCommit = false;
    }
    return release;
  });
  await assert.rejects(
    withRunBundleLockWaitBudget(60_000, () =>
      materializeRunBundle({
        ...f.request,
        acquireMedia: async (artifact, temp) => {
          destination = temp;
          stage = path.dirname(temp);
          assert.equal((await stat(path.join(stage, '.reservation'))).size, artifact.sizeBytes);
          const bytes = Buffer.from('video bytes');
          await writeFile(temp, bytes);
          expireCommit = true;
          return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
        },
      }),
    ),
    /wait budget exhausted/,
  );
  assert.ok(stage);
  assert.ok(destination);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(stage, '.reservation')), { code: 'ENOENT' });
  await assert.rejects(stat(stage), { code: 'ENOENT' });
  assert.equal(f.refs.length, 1, 'only the report metadata committed before expiry');
  const retained = await readRetainedRunBundle(f.store, f.refs[0]!, f.run.id);
  await assert.rejects(retained.resolveEntry('artifacts/capture.mp4'), { code: 'ENOENT' });
  assert.equal(await withRunBundleStoreLock(f.store, async () => 'available'), 'available');
});

test('housekeeping yields during gated run reads and preserves bundle selection and pins', async (t) => {
  const f = await fixture(t);
  const record = path.join(f.store.runsDir, `${f.run.id}.json`);
  const capture = (key: string) =>
    materializeRunBundle({
      ...f.request,
      captureKey: key,
      manifestDigest: key,
      commit: async (ref) => {
        f.run.artifactBundle = ref;
        await writeFile(record, JSON.stringify(f.run));
      },
    });
  const old = await capture('inventory-old');
  const current = await capture('inventory-current');
  for (const id of ['inventory-second', 'inventory-third']) {
    await writeFile(
      path.join(f.store.runsDir, `${id}.json`),
      JSON.stringify({ ...f.run, id, artifactBundle: undefined }),
    );
  }
  const expected = await runBundleHousekeepingPaths(f.store);
  assert.deepEqual(
    expected.filter((row) => row.store === 'run-bundles').map((row) => path.basename(row.path)),
    [old.ref.bundleDigest],
  );
  await writeFile(record, JSON.stringify(f.run));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let notify!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const original = fsp.readFile;
  let beforeRead = async () => {
    notify();
    await gate;
  };
  let gated = false;
  const mocked = t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof original>) => {
    if (String(args[0]) === record && !gated) {
      gated = true;
      await beforeRead();
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  let finished = false;
  const scan = withRunBundleStoreLock(f.store, () => runBundleHousekeepingPaths(f.store));
  const completed = scan.then((result) => {
    finished = true;
    return { kind: 'complete', result };
  });
  try {
    const first = await Promise.race([entered.then(() => ({ kind: 'read' })), completed]);
    assert.equal(first.kind, 'read', 'the inventory must await asynchronous record reads');
    await setImmediate();
    assert.equal(finished, false, 'other loop work runs while the record read is gated');
  } finally {
    release();
    await scan;
  }
  assert.deepEqual(await scan, expected, 'entries and retained bundle pins are unchanged');
  await writeFile(record, JSON.stringify(f.run));
  beforeRead = () => rm(record);
  gated = false;
  const removed = await runBundleHousekeepingPaths(f.store);
  assert.deepEqual(
    removed
      .filter((row) => row.store === 'run-bundles')
      .map((row) => path.basename(row.path))
      .sort(),
    [old.ref.bundleDigest, current.ref.bundleDigest].sort(),
    'a record moved after its stamp cannot leave a stale inventory entry',
  );
});

// TAT-5058: an earlier mirror left an older video in the gateway task while the slot re-recorded
// it. Payload completion fetches media from the slot, so the manifest must pair the slot's
// digest with the slot's size, whatever size the stale staging copy has.
for (const [label, stale] of [
  ['larger', Buffer.alloc(150_000, 7)],
  ['smaller', Buffer.alloc(10, 7)],
] as const) {
  test(`a ${label} stale staging copy of acquired media does not replace its size`, async (t) => {
    const f = await fixture(t);
    await writeFile(path.join(f.taskDir, 'artifacts/capture.mp4'), stale);
    const video = Buffer.alloc(120_000, 8);
    const digest = createHash('sha256').update(video).digest('hex');
    const result = await materializeRunBundle({
      ...f.request,
      artifacts: [
        f.artifacts[0]!,
        {
          path: 'artifacts/capture.mp4',
          purpose: 'video',
          sha256: digest,
          sizeBytes: video.length,
        },
      ],
      acquireMedia: async (_artifact, destination) => {
        await writeFile(destination, video);
        return { sha256: digest, bytes: video.length };
      },
    });
    assert.deepEqual(result.missingData, []);
    const key = Object.keys(result.manifest.entries).find((entry) =>
      entry.endsWith('/artifacts/capture.mp4'),
    )!;
    assert.deepEqual(result.manifest.entries[key], {
      path: key,
      sha256: digest,
      bytes: video.length,
    });
    const retained = await resolveRunBundleEntry({
      store: f.store,
      ref: result.ref,
      runId: f.run.id,
      path: 'artifacts/capture.mp4',
    });
    assert.deepEqual(await readFile(retained.path), video);
  });
}

// TAT-5058 retry: the capture before the staging fix persisted the slot digest with the stale
// mirror size. Resuming that bundle fails the same media every time, so a retry recaptures it.
for (const via of ['saved capture intent', 'existing bundle reference'] as const) {
  test(`a stale-size media capture is recaptured on retry through its ${via}`, async (t) => {
    const f = await fixture(t);
    const video = Buffer.alloc(120_000, 9);
    const digest = createHash('sha256').update(video).digest('hex');
    const fresh: ArtifactRef = {
      path: 'artifacts/capture.mp4',
      purpose: 'video',
      sha256: digest,
      sizeBytes: video.length,
    };
    const request: MaterializeRunBundleRequest = {
      ...f.request,
      artifacts: [f.artifacts[0]!, fresh],
      acquireMedia: async (_artifact, destination) => {
        await writeFile(destination, video);
        return { sha256: digest, bytes: video.length };
      },
    };
    const poisoned = await materializeRunBundle({
      ...request,
      artifacts: [f.artifacts[0]!, { ...fresh, sizeBytes: 150_000 }],
    });
    assert.deepEqual(poisoned.missingData, ['changed:artifacts/capture.mp4']);
    const retry: MaterializeRunBundleRequest =
      via === 'saved capture intent'
        ? request
        : { ...request, captureKey: 'generation-2:original-inventory', existingRef: poisoned.ref };
    const recovered = await materializeRunBundle(retry);
    assert.notEqual(recovered.ref.bundleDigest, poisoned.ref.bundleDigest);
    assert.deepEqual(recovered.missingData, []);
    const key = `tasks/${f.run.id}/artifacts/capture.mp4`;
    assert.deepEqual(recovered.manifest.entries[key], {
      path: key,
      sha256: digest,
      bytes: video.length,
    });
    const retained = await resolveRunBundleEntry({
      store: f.store,
      ref: recovered.ref,
      runId: f.run.id,
      path: 'artifacts/capture.mp4',
    });
    assert.deepEqual(await readFile(retained.path), video);
    const earlier = await readRetainedRunBundle(f.store, poisoned.ref, f.run.id);
    assert.equal(earlier.manifest.entries[key]?.bytes, 150_000, 'the earlier bundle is preserved');
    const again = await materializeRunBundle(retry);
    assert.deepEqual(again.ref, recovered.ref);
    assert.deepEqual(again.missingData, []);
  });
}
