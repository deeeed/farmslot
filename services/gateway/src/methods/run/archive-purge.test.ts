import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';

import type { Run, RunArtifactBundleRef } from '@farmslot/protocol';

import type { FarmStatusSlotRow } from '../../core/state.js';
import type { RunRetentionRoots } from '../../runs/retention.js';

import type { ArchivePurgeDeps } from './archive-purge.js';

// A farm of this file's own: the purge deletes, and runs, sessions and slots all resolve from here.
const farm = mkdtempSync(path.join(os.tmpdir(), 'archive-purge-farm-'));
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_ROOT = farm;
process.env.FARMSLOT_HOME = path.join(farm, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(farm, 'runs');
process.env.FARMSLOT_STATE_DIR = path.join(farm, 'state');
process.env.FARMSLOT_NATIVE_STATE_DIR = path.join(farm, 'native');
process.env.FARMSLOT_RUN_ARCHIVE_ROOT = path.join(farm, 'run-archive');
process.env.FARMSLOT_PROJECTS_DIR = path.join(farm, 'projects');
process.env.FARMSLOT_POOL_DIR = path.join(farm, 'pool');
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(farm, 'status.json');
for (const directory of ['home', 'runs', 'projects', 'pool', 'scripts', 'services/gateway'])
  mkdirSync(path.join(farm, directory), { recursive: true });
// What makes a directory a farm root.
for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json'])
  writeFileSync(path.join(farm, marker), '{}');
after(() => rmSync(farm, { recursive: true, force: true }));

const { claimSlotStatusIf, rewriteStatusFile, statusFile, updateSlotStatus } =
  await import('../../core/state.js');
const { useReviewWorkspaceStorage } = await import('../../review-workspaces/storage-use.js');
const { runBundleHome } = await import('../../run-completion/retained-artifacts.js');
const { nativeSessionManager } = await import('../../runners/native/manager.js');
const { DAY_MS } = await import('../../runs/retention.js');
const { finishStorageArchive, runArchiveRoot, stageStoragePaths, storageArchiveManifest } =
  await import('../../runs/storage-archive.js');
const { markArchivedRunDeleted, readRunDeletion } =
  await import('../../runs/storage-archive-purge.js');
const {
  archiveRun,
  createRun,
  deleteArchivedRun,
  deleteRun,
  getRun,
  persistRunNow,
  runsDirectory,
  runSessionArchiveDir,
  updateRun,
} = await import('../../runs/store.js');
const { runCleanup } = await import('./admin.js');
const { ARCHIVE_PURGE_DEPS, archivePurgeRoots, purgeRunArchives } =
  await import('./archive-purge.js');
const { RUN_RETENTION_DEPS, runRetentionPass } = await import('./retention.js');

for (const directory of [
  runsDirectory(),
  runSessionArchiveDir('run'),
  runBundleHome(),
  runArchiveRoot(),
  nativeSessionManager.root,
  statusFile,
])
  assert.ok(directory.startsWith(farm), `${directory} is private to this test`);

const KEEP_DAYS = 30;
/** Far enough ahead that everything archived during the test has expired. */
const later = () => Date.now() + (KEEP_DAYS + 10) * DAY_MS;

const deps = (overrides: Partial<ArchivePurgeDeps> = {}): ArchivePurgeDeps => ({
  ...ARCHIVE_PURGE_DEPS,
  archiveRetentionDays: () => KEEP_DAYS,
  retentionDays: () => 7,
  projectRepo: async () => 'o/r',
  openPrs: async () => [],
  slotRunIds: async () => new Set(),
  withBundleLock: async (operation) => operation(),
  ...overrides,
});

const bundle = (digest: string): RunArtifactBundleRef => ({
  storeId: 'store-1',
  bundleDigest: digest,
  taskKey: 'run',
  manifestDigest: 'manifest',
});

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'archive-purge-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const archiveRoot = path.join(tmp, 'run-archive');
  await mkdir(archiveRoot);
  const roots: RunRetentionRoots = {
    archiveRoot,
    runsDir: runsDirectory(),
    sessionArchive: runSessionArchiveDir,
    taskRoots: [path.join(tmp, 'tasks')],
    taskPins: path.join(tmp, 'pins'),
    nativeSessions: path.join(tmp, 'native'),
    reviewWorkspaces: path.join(tmp, 'review-workspaces'),
    bundles: { id: 'store-1', root: path.join(tmp, 'bundles') },
  };
  const run = async (changes: Partial<Run> = {}): Promise<Run> => {
    const created = createRun({
      flowType: 'fix-bug',
      project: 'purge-fixture',
      mode: 'autonomous',
      ticketOrPr: `PURGE-${path.basename(tmp)}`,
    });
    const task = path.join(roots.taskRoots[0]!, created.id);
    await mkdir(task, { recursive: true });
    await writeFile(path.join(task, 'TASK.md'), 'x'.repeat(4096));
    updateRun(created.id, {
      status: 'done',
      completedAt: new Date().toISOString(),
      taskFile: path.join(task, 'TASK.md'),
      ...changes,
    });
    await persistRunNow(created);
    t.after(async () => {
      if (!getRun(created.id)) return;
      updateRun(created.id, { status: 'done', completedAt: new Date().toISOString() });
      await deleteRun(created.id);
    });
    return created;
  };
  /** Archive paths under `key` the way the retention pass does. */
  const archive = async (key: string, files: { source: string; store: string }[]) => {
    await stageStoragePaths(archiveRoot, key, files);
    await finishStorageArchive(archiveRoot, key);
  };
  const archiveTask = (created: Run) =>
    archive(created.id, [{ source: path.dirname(created.taskFile!), store: 'task-dirs' }]);
  const manifest = async (key: string) =>
    JSON.parse(await readFile(storageArchiveManifest(archiveRoot, key), 'utf8'));
  /** Whether the archived bytes of every entry under `key` are still there. */
  const kept = async (key: string) =>
    (await manifest(key)).entries.every((entry: { destination: string }) =>
      existsSync(entry.destination),
    );
  const purge = (dryRun: boolean, overrides?: Partial<ArchivePurgeDeps>, now = later()) =>
    purgeRunArchives({ dryRun, now, roots }, deps(overrides));
  return { roots, run, archive, archiveTask, manifest, kept, purge };
}

test('a failed run nobody archived is swept, then its archive is purged once it expires', async (t) => {
  const f = await fixture(t);
  const failed = await f.run({ status: 'failed' });
  const task = path.dirname(failed.taskFile!);

  const swept = await runRetentionPass(
    { apply: true, roots: f.roots, now: Date.now() + 8 * DAY_MS },
    {
      ...RUN_RETENTION_DEPS,
      ...deps(),
      holdsSlot: async () => false,
    },
  );
  assert.ok(swept.runs.includes(failed.id));
  assert.equal(existsSync(task), false, 'the sweep moved the task directory');
  assert.equal(await f.kept(failed.id), true);

  // Not expired yet: archived now, asked 29 days on.
  const early = await f.purge(false, {}, Date.now() + (KEEP_DAYS - 1) * DAY_MS);
  assert.deepEqual(early.purged, []);
  assert.equal(await f.kept(failed.id), true);

  const before = await readFile(storageArchiveManifest(f.roots.archiveRoot, failed.id), 'utf8');
  const preview = await f.purge(true);
  assert.deepEqual(
    preview.purged.map((entry) => entry.key),
    [failed.id],
  );
  assert.ok(preview.purged[0]!.bytes >= 4096);
  assert.equal(await f.kept(failed.id), true, 'a dry run removes nothing');
  assert.equal(
    await readFile(storageArchiveManifest(f.roots.archiveRoot, failed.id), 'utf8'),
    before,
  );

  const purged = await f.purge(false);
  assert.deepEqual(purged.purged, preview.purged, 'the purge removes what the dry run named');
  const { entries } = await f.manifest(failed.id);
  assert.equal(existsSync(entries[0].destination), false);
  assert.equal(entries[0].state, 'purged');
  assert.ok(entries[0].purgedAt);
  assert.deepEqual((await f.purge(false)).purged, [], 'a repeat pass has nothing left');
});

test('expired archives stay while their run is active, kept, on an open PR or holding its slot', async (t) => {
  const f = await fixture(t);
  const active = await f.run({ status: 'monitoring', completedAt: undefined });
  const tagged = await f.run({ tags: ['keep'], familyId: 'tagged' });
  const open = await f.run({ prNumber: 5, familyId: 'open' });
  const slotted = await f.run({ familyId: 'slotted' });
  const free = await f.run({ familyId: 'free' });
  for (const run of [active, tagged, open, slotted, free]) await f.archiveTask(run);
  const result = await f.purge(false, {
    openPrs: async () => [5],
    slotRunIds: async () => new Set([slotted.id]),
  });
  assert.deepEqual(
    result.purged.map((entry) => entry.key),
    [free.id],
  );
  assert.deepEqual(result.held, {
    'not ended or archived': 1,
    'tagged keep': 1,
    'PR open': 1,
    'holds its slot': 1,
  });
  for (const run of [active, tagged, open, slotted]) assert.equal(await f.kept(run.id), true);
  // An unreadable PR list keeps the archive too.
  await f.archiveTask(await f.run({ prNumber: 6, familyId: 'unread' }));
  const unread = await f.purge(false, {
    openPrs: async () => {
      throw new Error('rate limited');
    },
  });
  assert.equal(unread.held['PR state unknown'], 2);
});

/** `reader` names the bundle archived under `owner`; both have ended. */
async function sharedBundle(f: Awaited<ReturnType<typeof fixture>>) {
  const digest = 'a'.repeat(64);
  const owner = await f.run({ familyId: 'owner', artifactBundle: bundle(digest) });
  const reader = await f.run({ familyId: 'reader', artifactBundle: bundle(digest) });
  const directory = path.join(f.roots.bundles!.root, 'sha256', digest);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'manifest.json'), '{}');
  await f.archive(owner.id, [{ source: directory, store: 'run-bundles' }]);
  return { owner, reader };
}

test('storage a held run still references stays, archived under another run', async (t) => {
  const f = await fixture(t);
  const { owner, reader } = await sharedBundle(f);
  updateRun(reader.id, { status: 'monitoring', completedAt: undefined });
  const held = await f.purge(false);
  assert.deepEqual(held.purged, []);
  assert.deepEqual(held.held, { 'referenced by another run': 1 });
  assert.equal(await f.kept(owner.id), true);

  updateRun(reader.id, { status: 'done', completedAt: new Date().toISOString() });
  assert.deepEqual(
    (await f.purge(false)).purged.map((entry) => entry.key),
    [owner.id],
  );
});

test('a reader that only holds its slot keeps storage archived under another run', async (t) => {
  const f = await fixture(t);
  const { owner, reader } = await sharedBundle(f);
  const result = await f.purge(false, { slotRunIds: async () => new Set([reader.id]) });
  assert.deepEqual(result.purged, []);
  assert.deepEqual(result.held, { 'referenced by another run': 1 });
  assert.equal(await f.kept(owner.id), true);
});

for (const who of ['owner', 'reader'] as const)
  test(`an archive stays when its ${who} is tagged keep while the purge is deciding`, async (t) => {
    const f = await fixture(t);
    const runs = await sharedBundle(f);
    const result = await f.purge(false, {
      // The last thing read before the decision: the tag lands after every earlier check.
      slotRunIds: async () => {
        updateRun(runs[who].id, { tags: ['keep'] });
        return new Set();
      },
    });
    assert.deepEqual(result.purged, []);
    assert.equal(await f.kept(runs.owner.id), true);
  });

/** Real slot rows in this process's own status file, dropped after the test. */
async function slotRows(t: TestContext, slots: FarmStatusSlotRow[]): Promise<void> {
  t.after(() => rm(statusFile, { force: true }));
  await rewriteStatusFile(() => ({ slots }));
}

for (const claimedBefore of ['the first', 'the second'] as const)
  test(`an activation on another slot keeps the archive when it claims before ${claimedBefore} slot read`, async (t) => {
    const f = await fixture(t);
    // `run.activateOnSlot` commits its claim of B while the run still records A.
    const run = await f.run({ slotId: 'slot-a', requestedSlotId: 'slot-a' });
    await f.archiveTask(run);
    await slotRows(t, [{ slot: 'slot-a' }, { slot: 'slot-b' }]);
    let reads = 0;
    const result = await f.purge(false, {
      slotRunIds: async () => {
        reads += 1;
        if (reads === (claimedBefore === 'the first' ? 1 : 2))
          await claimSlotStatusIf('slot-b', () => true, { current_run_id: run.id });
        return ARCHIVE_PURGE_DEPS.slotRunIds();
      },
    });
    assert.equal(reads, claimedBefore === 'the first' ? 1 : 2);
    assert.equal(getRun(run.id)?.slotId, 'slot-a', 'the run still records its old slot');
    assert.deepEqual(result.purged, []);
    assert.deepEqual(result.held, { 'holds its slot': 1 });
    assert.equal(await f.kept(run.id), true);

    await updateSlotStatus('slot-b', { current_run_id: null });
    const released = await f.purge(false, { slotRunIds: ARCHIVE_PURGE_DEPS.slotRunIds });
    assert.equal(released.purged.length, 1, 'nothing holds it once the slot is free');
  });

test('a slot that only reserves or still cleans up a run keeps its archive too', async (t) => {
  const f = await fixture(t);
  const pending: ((id: string) => FarmStatusSlotRow)[] = [
    (id) => ({ slot: 'handoff', current_run_id: 'other', handoff_run_id: id }),
    (id) => ({ slot: 'cleanup', cleanup_run_id: id }),
    (id) => ({ slot: 'mount', cleanup_awaiting_mount: id }),
    (id) => ({ slot: 'close', close_fence: { run_id: id, token: 't', since: '' } }),
  ];
  const rows: FarmStatusSlotRow[] = [];
  for (const row of pending) {
    const run = await f.run({ slotId: 'elsewhere' });
    await f.archiveTask(run);
    rows.push(row(run.id));
  }
  await slotRows(t, rows);
  const held = await f.purge(false, { slotRunIds: ARCHIVE_PURGE_DEPS.slotRunIds });
  assert.deepEqual(held.purged, []);
  assert.deepEqual(held.held, { 'holds its slot': pending.length });
});

test('a duplicate or unnamed slot row still holds the run it names', async (t) => {
  const f = await fixture(t);
  const [duplicate, unnamed] = [await f.run(), await f.run()];
  for (const run of [duplicate, unnamed]) await f.archiveTask(run);
  t.after(() => rm(statusFile, { force: true }));
  // Written past the gateway, which refuses to commit such rows itself.
  const slots = [
    { slot: 'slot-b' },
    { slot: 'slot-b', current_run_id: duplicate.id },
    { current_run_id: unnamed.id },
  ];
  await writeFile(statusFile, JSON.stringify({ slots }));
  const held = await f.purge(false, { slotRunIds: ARCHIVE_PURGE_DEPS.slotRunIds });
  assert.deepEqual(held.purged, []);
  assert.deepEqual(held.held, { 'holds its slot': 2 });
});

test('a held reader that names the storage through a link keeps it', async (t) => {
  const f = await fixture(t);
  const owner = await f.run({ familyId: 'owner' });
  const tasks = path.dirname(path.dirname(owner.taskFile!));
  const alias = path.join(path.dirname(tasks), 'alias');
  await symlink(tasks, alias);
  // Links to the directory itself dangle once it is archived; both spellings must still match.
  const direct = path.join(path.dirname(tasks), 'direct');
  await symlink(path.join(tasks, owner.id), direct);
  // A relative link, itself reached through a link: `..` starts where the link really is.
  await mkdir(path.join(tasks, 'links'));
  await symlink(path.join('..', owner.id), path.join(tasks, 'links', 'current'));
  const links = path.join(path.dirname(tasks), 'links-alias');
  await symlink(path.join(tasks, 'links'), links);
  await f.archiveTask(owner);
  for (const directory of [path.join(alias, owner.id), direct, path.join(links, 'current')]) {
    const reader = await f.run({
      familyId: 'reader',
      status: 'monitoring',
      completedAt: undefined,
      taskFile: path.join(directory, 'TASK.md'),
    });
    const result = await f.purge(false);
    assert.deepEqual(result.purged, [], directory);
    assert.deepEqual(result.held, { 'referenced by another run': 1 });
    updateRun(reader.id, { status: 'done', completedAt: new Date().toISOString() });
  }
  assert.equal((await f.purge(false)).purged.length, 1);
});

test('a cleanup removes only what its dry run named, though it archives failed runs too', async (t) => {
  const f = await fixture(t);
  const parent = await f.run({ familyId: 'family', completedAt: new Date(0).toISOString() });
  await f.archiveTask(parent);
  const child = await f.run({
    familyId: 'family',
    parentRunId: parent.id,
    flowType: 'pr-complete',
    status: 'failed',
  });
  // Eight days old: cleanup archives it, while a 14-day retention still lets it be replayed.
  const ended = new Date(Date.now() - 8 * DAY_MS).toISOString();
  Object.assign(getRun(child.id)!, { completedAt: ended, updatedAt: ended });
  t.after(() => deleteArchivedRun(child.id));
  const cleanup = (dryRun: boolean) =>
    runCleanup({ dryRun }, undefined, (options) =>
      purgeRunArchives(
        { ...options, roots: f.roots },
        deps({ archiveRetentionDays: () => 1e-9, retentionDays: () => 14 }),
      ),
    );
  const preview = await cleanup(true);
  const applied = await cleanup(false);
  assert.deepEqual(preview.runsArchived, [child.id]);
  assert.deepEqual(applied.runsArchived, [child.id]);
  assert.deepEqual(preview.archivePurge?.held, { 'inherited by an unsettled follow-up': 1 });
  assert.deepEqual(applied.archivePurge, preview.archivePurge);
  assert.equal(await f.kept(parent.id), true);
});

test('a preview reads the bundle store pairing and writes nothing', async (t) => {
  const runs = runsDirectory();
  const storeRoot = path.join(farm, 'unmounted', 'volume', 'bundles');
  const store = { version: 1, id: 'paired', runsDir: runs, root: storeRoot };
  const files = {
    // The store's volume is away, and a verified migration waits to be finished.
    [path.join(runBundleHome(), 'run-bundle-retention.json')]: {
      runBundleRetention: { storeRoot },
    },
    [path.join(runs, 'bundle-store-volume.json')]: { root: storeRoot },
    [path.join(runs, 'bundle-store.json')]: store,
    [path.join(runs, 'bundle-store-migration.json')]: {
      version: 1,
      phase: 'verified',
      home: runBundleHome(),
      store,
      settings: { runBundleRetention: {} },
    },
  };
  t.after(() => Promise.all(Object.keys(files).map((file) => rm(file, { force: true }))));
  for (const [file, value] of Object.entries(files)) await writeFile(file, JSON.stringify(value));
  const before = await readdir(farm, { recursive: true });
  assert.deepEqual((await archivePurgeRoots(true)).bundles, { id: 'paired', root: storeRoot });
  assert.deepEqual(await readdir(farm, { recursive: true }), before);
  for (const [file, value] of Object.entries(files))
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), value);
});

test('unknown slot ownership keeps every archive', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  assert.equal(existsSync(statusFile), false);
  const result = await f.purge(false, { slotRunIds: ARCHIVE_PURGE_DEPS.slotRunIds });
  assert.deepEqual(result.purged, []);
  assert.match(result.failed[0] ?? '', /slot ownership is unknown/);
  assert.equal(await f.kept(run.id), true);
});

for (const failing of ['second slot read', 'admission fence'] as const)
  test(`a failed ${failing} puts the storage back at once`, async (t) => {
    const f = await fixture(t);
    const run = await f.run();
    await f.archiveTask(run);
    const before = await readdir(path.join(f.roots.archiveRoot, run.id));
    let reads = 0;
    let detached: string[] = [];
    const result = await f.purge(false, {
      slotRunIds: async () => {
        reads += 1;
        if (reads < 2) return new Set();
        detached = await readdir(path.join(f.roots.archiveRoot, run.id));
        if (failing === 'second slot read') throw new Error('status file unreadable');
        return new Set();
      },
      withBundleLock: async (operation) => {
        const result = await operation();
        if (failing === 'admission fence') throw new Error('lock lost');
        return result;
      },
    });
    assert.ok(
      detached.some((name) => name.startsWith('.purging-')),
      'it had been detached',
    );
    assert.deepEqual(result.purged, []);
    assert.match(result.failed[0] ?? '', /status file unreadable|lock lost/);
    assert.deepEqual(await readdir(path.join(f.roots.archiveRoot, run.id)), before);
    assert.equal(await f.kept(run.id), true);
  });

test('a reader created and archived after the purge began still keeps the storage', async (t) => {
  const f = await fixture(t);
  const { owner } = await sharedBundle(f);
  const earlier = await f.run({ familyId: 'earlier' });
  await f.archiveTask(earlier);
  let late: Run | undefined;
  const result = await f.purge(false, {
    // Whichever archive is decided first, a new reader is archived before the owner's decision.
    slotRunIds: async () => {
      if (late) return new Set();
      late = await f.run({
        familyId: 'late',
        tags: ['keep'],
        artifactBundle: owner.artifactBundle,
      });
      t.after(() => deleteArchivedRun(late!.id));
      assert.equal(await archiveRun(late.id), true);
      return new Set();
    },
  });
  assert.ok(late);
  assert.equal(await f.kept(owner.id), true);
  assert.equal(result.held['referenced by another run'], 1);
});

test('a deleted run keeps its archive while a review or follow-up still reads it', async (t) => {
  const f = await fixture(t);
  const prior = await f.run({ familyId: 'prior' });
  const parent = await f.run({ familyId: 'parent' });
  for (const run of [prior, parent]) {
    await f.archiveTask(run);
    await markArchivedRunDeleted(f.roots.archiveRoot, run.id, run.familyId);
    await deleteRun(run.id);
  }
  const running = { status: 'monitoring' as const, completedAt: undefined };
  const review = await f.run({
    ...running,
    flowType: 'review-pr',
    repeatReviewContext: {
      version: 1,
      chainId: 'chain',
      generation: 2,
      priorRunId: prior.id,
      priorFamilyId: 'prior',
      repository: 'o/r',
      prNumber: 9,
      currentHeadSha: 'c'.repeat(40),
      verdict: 'request changes',
      unresolvedFindings: [],
      artifactRefs: [],
      farmslotEvidenceRefs: [],
      mode: 'warm',
      validationDepth: 'static-code',
    },
  });
  const followUp = await f.run({
    ...running,
    flowType: 'pr-complete',
    familyId: 'parent',
    parentRunId: parent.id,
  });
  assert.deepEqual((await f.purge(false)).held, {
    'prior of an in-flight review': 1,
    'inherited by an unsettled follow-up': 1,
  });
  for (const run of [review, followUp])
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
  assert.equal((await f.purge(false)).purged.length, 2);
});

test('an archive that expires during a review admission is reported held, not skipped', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const result = await useReviewWorkspaceStorage(() => f.purge(false));
  assert.deepEqual(result.held, { 'a review workspace is being admitted': 1 });
  assert.equal(await f.kept(run.id), true);
});

test('a recently failed follow-up keeps the archives of the family it would replay from', async (t) => {
  const f = await fixture(t);
  const parent = await f.run({ familyId: 'family', completedAt: new Date(0).toISOString() });
  await f.archiveTask(parent);
  const now = later();
  const child = await f.run({
    familyId: 'family',
    parentRunId: parent.id,
    flowType: 'pr-complete',
    status: 'failed',
    completedAt: new Date(now - DAY_MS).toISOString(),
  });
  assert.deepEqual((await f.purge(false, {}, now)).held, {
    'inherited by an unsettled follow-up': 1,
  });
  updateRun(child.id, { completedAt: new Date(now - 8 * DAY_MS).toISOString() });
  assert.equal((await f.purge(false, {}, now)).purged.length, 1);
});

test('a reference-only import, whose run id is not a uuid, expires like any run', async (t) => {
  const f = await fixture(t);
  const source = path.join(f.roots.taskRoots[0]!, 'imported');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'bytes'), 'x');
  const id = 'ref-1a2b3c4d-0123456789ab';
  await f.archive(id, [{ source, store: 'task-dirs' }]);
  await markArchivedRunDeleted(f.roots.archiveRoot, id, id);
  assert.deepEqual(
    (await f.purge(false)).purged.map((entry) => entry.key),
    [id],
  );
});

test('the deletion note never writes through a link, and a link is not a note', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const { archiveRoot } = f.roots;
  const outside = path.join(path.dirname(archiveRoot), 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'file'), 'precious');
  const marker = path.join(archiveRoot, run.id, 'run-deleted');
  await symlink(path.join(outside, 'file'), marker);
  await assert.rejects(markArchivedRunDeleted(archiveRoot, run.id, 'family'), /EEXIST/);
  assert.equal(await readFile(path.join(outside, 'file'), 'utf8'), 'precious');
  assert.equal(readRunDeletion(archiveRoot, run.id), undefined);
  const linked = '22222222-3333-4444-5555-666666666666';
  await symlink(outside, path.join(archiveRoot, linked));
  await markArchivedRunDeleted(archiveRoot, linked, 'family');
  assert.deepEqual(await readdir(outside), ['file']);
  // Nor may the archive root itself be a link into another archive.
  const linkedRoot = path.join(path.dirname(archiveRoot), 'linked-root');
  await symlink(archiveRoot, linkedRoot);
  await rm(marker);
  for (const root of [linkedRoot, `${linkedRoot}/`])
    await markArchivedRunDeleted(root, run.id, 'family');
  assert.equal(existsSync(marker), false);
  for (const root of [linkedRoot, `${linkedRoot}/`]) {
    const roots = { ...f.roots, archiveRoot: root };
    const result = await purgeRunArchives({ dryRun: false, now: later(), roots }, deps());
    assert.match(result.skipped ?? '', /No run archive/, root);
  }
  for (const root of ['', path.relative(process.cwd(), archiveRoot)]) {
    const roots = { ...f.roots, archiveRoot: root };
    await assert.rejects(
      purgeRunArchives({ dryRun: false, now: later(), roots }, deps()),
      /must be an absolute directory/,
    );
  }
  assert.equal(await f.kept(run.id), true);
});

test('an archive with no run record is purged only when the run was deleted here', async (t) => {
  const f = await fixture(t);
  const unknown = '11111111-2222-3333-4444-555555555555';
  const deleted = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  for (const key of [unknown, deleted]) {
    const source = path.join(f.roots.taskRoots[0]!, key);
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'bytes'), 'x');
    await f.archive(key, [{ source, store: 'task-dirs' }]);
  }
  await markArchivedRunDeleted(f.roots.archiveRoot, deleted, deleted);
  const result = await f.purge(false);
  assert.deepEqual(
    result.purged.map((entry) => entry.key),
    [deleted],
  );
  assert.deepEqual(result.held, { 'no run record in this store': 1 });
  assert.equal(await f.kept(unknown), true);
  // A note that does not say when, and whose family, is no evidence of a deletion.
  for (const note of ['{}', '{"deletedAt":"2026-01-01"}', '{"deletedAt":"soon","familyId":"f"}']) {
    await writeFile(path.join(f.roots.archiveRoot, unknown, 'run-deleted'), note);
    const invalid = await f.purge(false);
    assert.deepEqual(invalid.purged, []);
    assert.match(invalid.failed[0] ?? '', /not a run deletion note/);
    assert.equal(await f.kept(unknown), true);
  }
});

test('orphan slot scaffolding expires too; other tenants of the archive root are never touched', async (t) => {
  const f = await fixture(t);
  const source = path.join(f.roots.taskRoots[0]!, 'scaffolding');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'bytes'), 'x');
  await f.archive('slot-scaffolding-slot-1', [{ source, store: 'slot-scaffolding' }]);
  // Shaped like an expired run archive, so only their names tell them apart.
  const tenants = ['run-bundle-media', 'bundle-housekeeping', 'bundle-records-2026-01-01T00'];
  for (const tenant of tenants) {
    const bytes = path.join(f.roots.taskRoots[0]!, tenant);
    await mkdir(bytes, { recursive: true });
    await writeFile(path.join(bytes, 'bytes'), 'tenant');
    await f.archive(tenant, [{ source: bytes, store: 'bundle-housekeeping' }]);
  }
  await writeFile(path.join(f.roots.archiveRoot, 'native-journals.json'), '{}');
  const result = await f.purge(false);
  assert.deepEqual(
    result.purged.map((entry) => entry.key),
    ['slot-scaffolding-slot-1'],
  );
  assert.deepEqual(result.held, {}, 'other tenants are not even asked about');
  assert.deepEqual(result.failed, []);
  for (const tenant of tenants) assert.equal(await f.kept(tenant), true, tenant);
  assert.ok(existsSync(path.join(f.roots.archiveRoot, 'native-journals.json')));
});

test('a dry run names what an interrupted purge left undecided', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const intact = await f.purge(true);
  const directory = path.join(f.roots.archiveRoot, run.id);
  const generation = (await readdir(directory)).find((name) => name !== 'manifest.json')!;
  await rename(path.join(directory, generation), path.join(directory, `.purging-${generation}`));
  const preview = await f.purge(true);
  assert.deepEqual(preview.purged, intact.purged);
  assert.ok((await readdir(directory)).includes(`.purging-${generation}`), 'nothing is moved');
  assert.deepEqual((await f.purge(false)).purged, preview.purged, 'the purge removes the same');
  assert.deepEqual(await readdir(directory), ['manifest.json']);
});

for (const recorded of [true, false])
  test(`a purge cut short ${recorded ? 'after' : 'before'} its record is settled by the next pass`, async (t) => {
    const f = await fixture(t);
    const run = await f.run({ tags: ['keep'] });
    await f.archiveTask(run);
    const directory = path.join(f.roots.archiveRoot, run.id);
    const generation = (await readdir(directory)).find((name) => name !== 'manifest.json')!;
    await rename(path.join(directory, generation), path.join(directory, `.purging-${generation}`));
    const manifest = await f.manifest(run.id);
    if (recorded) {
      Object.assign(manifest.entries[0], { state: 'purged', purgedAt: new Date().toISOString() });
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
    }
    await f.purge(true);
    assert.ok((await readdir(directory)).includes(`.purging-${generation}`), 'not by a dry run');
    assert.deepEqual((await f.purge(false)).failed, []);
    assert.equal(await f.kept(run.id), !recorded, 'an undecided removal is undone');
    assert.equal((await readdir(directory)).includes(`.purging-${generation}`), false);
  });

test('an archive moved to another root is purged there, not at its recorded path', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const file = storageArchiveManifest(f.roots.archiveRoot, run.id);
  const manifest = await f.manifest(run.id);
  const real = manifest.entries[0].destination as string;
  const outside = path.join(path.dirname(f.roots.archiveRoot), 'old-volume');
  manifest.entries[0].destination = real.replace(f.roots.archiveRoot, outside);
  await mkdir(path.dirname(manifest.entries[0].destination), { recursive: true });
  await writeFile(manifest.entries[0].destination, 'another copy');
  await writeFile(file, JSON.stringify(manifest));
  assert.equal((await f.purge(false)).purged.length, 1);
  assert.equal(existsSync(real), false);
  assert.ok(existsSync(manifest.entries[0].destination), 'nothing outside the current root goes');
});

test('archives are kept by default, and an isolated run store never reads the default archive', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const off = await f.purge(false, {
    archiveRetentionDays: ARCHIVE_PURGE_DEPS.archiveRetentionDays,
  });
  assert.match(off.skipped ?? '', /archiveRetentionDays is 0/);
  assert.equal(await f.kept(run.id), true);
  assert.deepEqual(await readdir(f.roots.archiveRoot), [run.id]);
  // A preview before opting in names an age; only a dry run takes one.
  const off0 = { archiveRetentionDays: () => 0 };
  const ask = (dryRun: boolean) =>
    purgeRunArchives({ dryRun, previewDays: 30, now: later(), roots: f.roots }, deps(off0));
  assert.equal((await ask(true)).purged.length, 1);
  assert.match((await ask(false)).skipped ?? '', /archiveRetentionDays is 0/);
  await assert.rejects(runCleanup({ dryRun: false, archiveRetentionDays: 30 }), /dry run only/);
  assert.equal(await f.kept(run.id), true);
  const isolated = await purgeRunArchives({ dryRun: false, now: later() }, deps());
  assert.match(isolated.skipped ?? '', /Isolated run stores/);
});
