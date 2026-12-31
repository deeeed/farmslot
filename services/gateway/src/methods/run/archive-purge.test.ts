import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { Run, RunArtifactBundleRef } from '@farmslot/protocol';

import { DAY_MS, type RunRetentionRoots } from '../../runs/retention.js';
import {
  finishStorageArchive,
  stageStoragePaths,
  storageArchiveManifest,
} from '../../runs/storage-archive.js';
import { markArchivedRunDeleted } from '../../runs/storage-archive-purge.js';
import {
  createRun,
  deleteRun,
  persistRunNow,
  runsDirectory,
  runSessionArchiveDir,
  updateRun,
} from '../../runs/store.js';

import { ARCHIVE_PURGE_DEPS, type ArchivePurgeDeps, purgeRunArchives } from './archive-purge.js';
import { RUN_RETENTION_DEPS, runRetentionPass } from './retention.js';

const KEEP_DAYS = 30;
/** Far enough ahead that everything archived during the test has expired. */
const later = () => Date.now() + (KEEP_DAYS + 10) * DAY_MS;

const deps = (overrides: Partial<ArchivePurgeDeps> = {}): ArchivePurgeDeps => ({
  ...ARCHIVE_PURGE_DEPS,
  archiveRetentionDays: () => KEEP_DAYS,
  retentionDays: () => 7,
  projectRepo: async () => 'o/r',
  openPrs: async () => [],
  holdsSlot: async () => false,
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
      withBundleLock: async <T>(operation: () => Promise<T>) => operation(),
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
    holdsSlot: async (run) => run.id === slotted.id,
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

test('storage a held run still references stays, archived under another run', async (t) => {
  const f = await fixture(t);
  const digest = 'a'.repeat(64);
  const owner = await f.run({ familyId: 'owner', artifactBundle: bundle(digest) });
  const reader = await f.run({
    familyId: 'reader',
    status: 'monitoring',
    completedAt: undefined,
    artifactBundle: bundle(digest),
  });
  const directory = path.join(f.roots.bundles!.root, 'sha256', digest);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'manifest.json'), '{}');
  await f.archive(owner.id, [{ source: directory, store: 'run-bundles' }]);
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

test('a run that comes back into use between the listing and the removal keeps its archive', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  let checks = 0;
  const result = await f.purge(false, { holdsSlot: async () => ++checks > 1 });
  assert.deepEqual(result.purged, []);
  assert.deepEqual(result.held, { 'holds its slot': 1 });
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
  await markArchivedRunDeleted(f.roots.archiveRoot, deleted);
  const result = await f.purge(false);
  assert.deepEqual(
    result.purged.map((entry) => entry.key),
    [deleted],
  );
  assert.deepEqual(result.held, { 'no run record in this store': 1 });
  assert.equal(await f.kept(unknown), true);
});

test('orphan slot scaffolding expires too; other tenants of the archive root are never touched', async (t) => {
  const f = await fixture(t);
  const source = path.join(f.roots.taskRoots[0]!, 'scaffolding');
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, 'bytes'), 'x');
  await f.archive('slot-scaffolding-slot-1', [{ source, store: 'slot-scaffolding' }]);
  const tenants = [
    'run-bundle-media/a/b',
    'bundle-housekeeping/c',
    'bundle-records-2026-01-01T00/d',
  ];
  for (const tenant of tenants) {
    const file = path.join(f.roots.archiveRoot, tenant);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'tenant');
  }
  await writeFile(path.join(f.roots.archiveRoot, 'native-journals.json'), '{}');
  const result = await f.purge(false);
  assert.deepEqual(
    result.purged.map((entry) => entry.key),
    ['slot-scaffolding-slot-1'],
  );
  assert.deepEqual(result.failed, []);
  for (const tenant of [...tenants, 'native-journals.json'])
    assert.ok(existsSync(path.join(f.roots.archiveRoot, tenant)), tenant);
});

test('a purge cut short after its record finishes on the next pass', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const file = storageArchiveManifest(f.roots.archiveRoot, run.id);
  const manifest = await f.manifest(run.id);
  manifest.entries[0].state = 'purged';
  manifest.entries[0].purgedAt = new Date().toISOString();
  await writeFile(file, JSON.stringify(manifest));
  const result = await f.purge(false);
  assert.equal(result.purged.length, 1);
  assert.equal(existsSync(manifest.entries[0].destination), false);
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

test('0 days keeps every archive, and an isolated run store never reads the default one', async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.archiveTask(run);
  const off = await f.purge(false, { archiveRetentionDays: () => 0 });
  assert.match(off.skipped ?? '', /archiveRetentionDays is 0/);
  assert.equal(await f.kept(run.id), true);
  assert.deepEqual(await readdir(f.roots.archiveRoot), [run.id]);
  const isolated = await purgeRunArchives({ dryRun: false, now: later() }, deps());
  assert.match(isolated.skipped ?? '', /Isolated run stores/);
});
