import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import * as bundles from './retained.js';

const MEDIA = 'artifacts/clip.mp4';

/** A paired cold store, its hot spool, and one run captured into the spool. */
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bundle-spool-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const runsDir = path.join(root, 'runs');
  const cold = await bundles.openRunBundleStore({ home, runsDir, create: true });
  const spool = await bundles.openRunBundleSpool({
    runsDir,
    root: path.join(root, 'spool'),
    create: true,
  });
  const taskDir = path.join(root, 'task');
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(path.join(taskDir, 'TASK.md'), 'spooled proof');
  const media = Buffer.from('spooled media bytes');
  await writeFile(path.join(taskDir, MEDIA), media);
  const run: Run = {
    id: 'spooled',
    familyId: 'spooled',
    lane: 'production',
    flowType: 'qa',
    mode: 'validation',
    status: 'done',
    project: 'demo',
    ticketOrPr: 'DEMO-1',
    slotId: null,
    branch: null,
    taskFile: path.join(taskDir, 'TASK.md'),
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'scripted', runner: 'scripted' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const capture = (store: bundles.RunBundleStore, captureKey = 'spooled') =>
    bundles.materializeRunBundle({
      store,
      farmslotRoot: root,
      run,
      taskDir,
      artifacts: [
        { path: 'TASK.md', purpose: 'task-input' },
        {
          path: MEDIA,
          purpose: 'video',
          sha256: createHash('sha256').update(media).digest('hex'),
          sizeBytes: media.byteLength,
        },
      ],
      captureKey,
      manifestDigest: 'spooled',
      commit: async (ref) => {
        run.artifactBundle = ref;
      },
    });
  const captured = await capture(spool);
  const bundleIn = (store: bundles.RunBundleStore) =>
    path.join(store.root, 'sha256', captured.ref.bundleDigest);
  return { root, home, runsDir, cold, spool, run, ref: captured.ref, bundleIn, capture };
}

test('the spool shares the pairing id and refuses a missing pairing, the paired root or another owner', async (t) => {
  const f = await fixture(t);
  assert.equal(f.spool.id, f.cold.id);
  assert.equal(f.spool.tier, 'spool');
  assert.equal(f.ref.storeId, f.cold.id);
  const bare = await realpath(await mkdtemp(path.join(tmpdir(), 'bundle-spool-bare-')));
  t.after(() => rm(bare, { recursive: true, force: true }));
  await assert.rejects(
    bundles.openRunBundleSpool({ runsDir: bare, root: path.join(bare, 'spool'), create: true }),
    /pairing is missing/,
  );
  await assert.rejects(
    bundles.openRunBundleSpool({ runsDir: f.runsDir, root: f.cold.root }),
    /cannot be the paired store root/,
  );
  const unspooled = path.join(f.root, 'unspooled');
  await assert.rejects(bundles.openRunBundleSpool({ runsDir: f.runsDir, root: unspooled }), {
    code: 'ENOENT',
    message: /does not exist yet: nothing has been spooled/,
  });
  await mkdir(unspooled);
  await assert.rejects(bundles.openRunBundleSpool({ runsDir: f.runsDir, root: unspooled }), {
    code: 'ENOENT',
    message: /has no store\.json yet/,
  });
  await writeFile(path.join(f.spool.root, 'store.json'), JSON.stringify({ id: 'other' }));
  await assert.rejects(
    bundles.openRunBundleSpool({ runsDir: f.runsDir, root: f.spool.root }),
    /different Run store/,
  );
});

test('a spooled bundle reads from the spool, and its ref reads from the cold store after a flush', async (t) => {
  const f = await fixture(t);
  assert.equal(
    await (await bundles.readRetainedRunBundle(f.spool, f.ref, f.run.id)).readText('TASK.md'),
    'spooled proof',
  );
  await assert.rejects(bundles.readRetainedRunBundle(f.cold, f.ref, f.run.id), { code: 'ENOENT' });
  assert.deepEqual(await bundles.runBundleSpoolUsage(f.spool), {
    bundles: 1,
    bytes: JSON.parse(
      await readFile(path.join(f.spool.root, 'usage', `${f.ref.bundleDigest}.json`), 'utf8'),
    ).bytes,
  });

  const result = await bundles.flushRunBundleSpool({
    spool: f.spool,
    cold: f.cold,
    flushable: () => true,
  });
  assert.deepEqual(result, { archivedDigests: [f.ref.bundleDigest], pendingDigests: [] });
  assert.equal(existsSync(f.bundleIn(f.spool)), false);
  for (const record of bundles.runBundleRecordPaths(f.spool.root, f.ref.bundleDigest))
    assert.equal(existsSync(record), false);
  assert.equal(existsSync(path.join(f.cold.root, 'staging', `spool-${f.ref.bundleDigest}`)), false);
  const cold = await bundles.readRetainedRunBundle(f.cold, f.ref, f.run.id);
  assert.equal(await cold.readText(MEDIA), 'spooled media bytes');
  assert.ok(existsSync(path.join(f.cold.root, 'usage', `${f.ref.bundleDigest}.json`)));
  assert.deepEqual(await bundles.runBundleSpoolUsage(f.spool), { bundles: 0, bytes: 0 });
});

test('a bundle a live run owns stays spooled', async (t) => {
  const f = await fixture(t);
  const result = await bundles.flushRunBundleSpool({
    spool: f.spool,
    cold: f.cold,
    flushable: (manifest) => !manifest.runs.some((run) => run.originalRunId === f.run.id),
  });
  assert.deepEqual(result, { archivedDigests: [], pendingDigests: [f.ref.bundleDigest] });
  assert.ok(existsSync(f.bundleIn(f.spool)));
  assert.equal(existsSync(f.bundleIn(f.cold)), false);
});

test('a corrupt spool copy or a foreign cold store is refused and the spool copy is kept', async (t) => {
  const f = await fixture(t);
  const foreign = { ...f.cold, id: 'another-store' };
  await assert.rejects(
    bundles.flushRunBundleSpool({ spool: f.spool, cold: foreign, flushable: () => true }),
    /does not belong to this paired store/,
  );
  const payload = path.join(f.bundleIn(f.spool), 'tasks', f.ref.taskKey, MEDIA);
  await chmod(payload, 0o600);
  await writeFile(payload, 'tampered media byte');
  await assert.rejects(
    bundles.flushRunBundleSpool({ spool: f.spool, cold: f.cold, flushable: () => true }),
    /Run bundle spool entry verification failed/,
  );
  assert.ok(existsSync(payload));
  assert.equal(existsSync(f.bundleIn(f.cold)), false);
});

test('an interrupted flush retries from its staged copy', async (t) => {
  const f = await fixture(t);
  const stage = path.join(f.cold.root, 'staging', `spool-${f.ref.bundleDigest}`);
  // A partial copy from a flush the cold volume dropped out of.
  await mkdir(path.join(stage, 'tasks'), { recursive: true });
  await writeFile(path.join(stage, 'manifest.json'), 'partial');
  await writeFile(path.join(stage, 'stale.tmp'), 'left behind');
  const result = await bundles.flushRunBundleSpool({
    spool: f.spool,
    cold: f.cold,
    flushable: () => true,
  });
  assert.deepEqual(result.archivedDigests, [f.ref.bundleDigest]);
  assert.equal(existsSync(path.join(f.bundleIn(f.cold), 'stale.tmp')), false);
  assert.equal(
    await (await bundles.readRetainedRunBundle(f.cold, f.ref, f.run.id)).readText(MEDIA),
    'spooled media bytes',
  );
});

test('maxSpoolBytes defaults to 5 GiB and must be a positive byte count', async (t) => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'bundle-spool-settings-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal(bundles.runBundleRetentionSettings(home).maxSpoolBytes, 5 * 1024 ** 3);
  const file = path.join(home, 'run-bundle-retention.json');
  await writeFile(file, JSON.stringify({ runBundleRetention: { maxSpoolBytes: 1024 } }));
  assert.equal(bundles.runBundleRetentionSettings(home).maxSpoolBytes, 1024);
  await writeFile(file, JSON.stringify({ runBundleRetention: { maxSpoolBytes: 0, x: 1 } }));
  assert.throws(() => bundles.runBundleRetentionSettings(home), /maxSpoolBytes/);
});

test('a capture already committed to the cold store replays into the spool and keeps the cold intent', async (t) => {
  const f = await fixture(t);
  const coldCapture = await f.capture(f.cold, 'before-detach');
  const coldIntents = path.join(f.runsDir, 'bundle-intents');
  const coldIntent = (await readdir(coldIntents)).filter((name) => name.endsWith('.json'));
  const before = await readFile(path.join(coldIntents, coldIntent[0]!), 'utf8');
  // The same capture key after the gateway switched to the spool.
  const replay = await f.capture(f.spool, 'before-detach');
  assert.ok(existsSync(path.join(f.spool.root, 'sha256', replay.ref.bundleDigest)));
  assert.equal(
    await (await bundles.readRetainedRunBundle(f.spool, replay.ref, f.run.id)).readText('TASK.md'),
    'spooled proof',
  );
  assert.equal(await readFile(path.join(coldIntents, coldIntent[0]!), 'utf8'), before);
  assert.ok(existsSync(path.join(f.cold.root, 'sha256', coldCapture.ref.bundleDigest)));
});

test('a paired configured root never recreates its owner marker', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bundle-spool-owner-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const runsDir = path.join(root, 'runs');
  const storeRoot = path.join(root, 'external', 'store');
  await mkdir(home, { recursive: true });
  await mkdir(path.dirname(storeRoot), { recursive: true });
  await writeFile(
    path.join(home, 'run-bundle-retention.json'),
    JSON.stringify({ runBundleRetention: { storeRoot } }),
  );
  await bundles.openRunBundleStore({ home, runsDir, create: true });
  assert.ok(existsSync(path.join(storeRoot, 'store.json')));
  // A blank replacement disk mounted at the same path.
  await rm(storeRoot, { recursive: true, force: true });
  await mkdir(storeRoot);
  await assert.rejects(
    bundles.openRunBundleStore({ home, runsDir, create: true }),
    /belongs to a different Run store/,
  );
  assert.equal(existsSync(path.join(storeRoot, 'store.json')), false);
});

test('a run that comes back to life before the lock keeps its bundle spooled', async (t) => {
  const f = await fixture(t);
  let checks = 0;
  const result = await bundles.flushRunBundleSpool({
    spool: f.spool,
    cold: f.cold,
    flushable: () => ++checks === 1,
  });
  assert.equal(checks, 2);
  assert.deepEqual(result, { archivedDigests: [], pendingDigests: [f.ref.bundleDigest] });
  assert.ok(existsSync(path.join(f.bundleIn(f.spool), 'manifest.json')));
});

test('a copy left by an interrupted spool cleanup is outside the spool and removed by the next pass', async (t) => {
  const f = await fixture(t);
  const leftover = path.join(f.spool.root, 'flushed', `${'0'.repeat(64)}-interrupted`);
  await mkdir(path.join(leftover, 'tasks'), { recursive: true });
  await writeFile(path.join(leftover, 'tasks', 'partial'), 'half deleted');
  assert.deepEqual(await bundles.runBundleSpoolUsage(f.spool), {
    bundles: 1,
    bytes: (await bundles.runBundleSpoolUsage(f.spool)).bytes,
  });
  const result = await bundles.flushRunBundleSpool({
    spool: f.spool,
    cold: f.cold,
    flushable: () => true,
  });
  assert.deepEqual(result.archivedDigests, [f.ref.bundleDigest]);
  assert.equal(existsSync(leftover), false);
  assert.deepEqual(await readdir(path.join(f.spool.root, 'flushed')), []);
});

test('a different owner mounted at the cold path after the batch check refuses the handoff', async (t) => {
  const f = await fixture(t);
  const original = `${f.cold.root}.original`;
  await assert.rejects(
    bundles.flushRunBundleSpool({
      spool: f.spool,
      cold: f.cold,
      flushable: () => true,
      // The paired disk leaves and another appears at the same path before the copy.
      assertColdWriteRoom: async (root) => {
        await rename(root, original);
        await mkdir(root);
        await writeFile(
          path.join(root, 'store.json'),
          JSON.stringify({ ...f.cold, id: 'replacement' }),
        );
      },
    }),
    /owner changed during the flush/,
  );
  assert.ok(existsSync(path.join(f.bundleIn(f.spool), 'manifest.json')));
  assert.equal(existsSync(path.join(f.cold.root, 'sha256')), false);
  assert.equal(existsSync(path.join(f.cold.root, 'staging')), false);
});

test('an interrupted first pairing of a configured root is adopted from its owner marker', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bundle-spool-first-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const runsDir = path.join(root, 'runs');
  const storeRoot = path.join(root, 'external', 'store');
  await mkdir(home, { recursive: true });
  await mkdir(path.dirname(storeRoot), { recursive: true });
  await writeFile(
    path.join(home, 'run-bundle-retention.json'),
    JSON.stringify({ runBundleRetention: { storeRoot } }),
  );
  const first = await bundles.openRunBundleStore({ home, runsDir, create: true });
  // The marker was written; the local pairing was not.
  await rm(path.join(await realpath(runsDir), 'bundle-store.json'));
  const recovered = await bundles.openRunBundleStore({ home, runsDir, create: true });
  assert.equal(recovered.id, first.id);
  assert.ok(existsSync(path.join(runsDir, 'bundle-store.json')));
});

test('the same capture key spools again after its first spooled bundle flushed', async (t) => {
  const f = await fixture(t);
  await bundles.flushRunBundleSpool({ spool: f.spool, cold: f.cold, flushable: () => true });
  assert.deepEqual(await readdir(path.join(f.runsDir, 'bundle-intents', 'spool')), []);
  // A second outage replays the capture key the first outage spooled.
  const again = await f.capture(f.spool);
  assert.ok(existsSync(path.join(f.spool.root, 'sha256', again.ref.bundleDigest, 'manifest.json')));
  assert.equal(
    await (await bundles.readRetainedRunBundle(f.spool, again.ref, f.run.id)).readText(MEDIA),
    'spooled media bytes',
  );
});
