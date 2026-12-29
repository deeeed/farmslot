import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { openRunBundleStore } from '@farmslot/run-bundle';

import './paths-migrate.test-home.js';

import { migratePaths } from './paths-migrate.js';
import { assertLegacy, assertMigrated, fixture, put } from './paths-migrate.test-support.js';
import { inventory } from './paths-migrate-io.js';
import { json } from './paths-migrate-rewrite.js';

test('archived evidence keeps its bytes and manifest digest after apply', async (t) => {
  const f = await fixture(t);
  const evidence = path.join(f.archive, 'run-a/old-generation/evidence.json');
  const raw = `{ "path": "${f.home}/task-pins/pin", "proof": true }\n`;
  await put(evidence, raw);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const identity = (await inventory(evidence))[''];
  const verifiedCopy = { '': `${identity.mode}:${sha256}` };
  const manifest = await json(f.manifest);
  assert.ok(manifest && typeof manifest === 'object' && 'entries' in manifest);
  assert.ok(Array.isArray(manifest.entries));
  manifest.entries.push({
    destination: evidence,
    verifiedCopy,
    state: 'archived',
    completedAt: '2026-01-01',
  });
  await put(f.manifest, manifest);
  // Nested manifests are evidence too, even when they look like storage manifests.
  const nested = path.join(f.archive, 'run-a/old-generation/task/manifest.json');
  await put(nested, { runId: 'task', entries: [{ destination: evidence }], path: f.home });
  const nestedBytes = await readFile(nested);
  const opaque = path.join(f.archive, 'run-a/old-generation/task/artifacts/manifest.json');
  await put(opaque, 'Recipe artifact ' + f.home);
  const opaqueBytes = await readFile(opaque);
  const plan = await migratePaths(f.options, 'apply');
  const moved = path.join(plan.dataRoot, 'run-archive/run-a/old-generation/evidence.json');
  assert.equal(await readFile(moved, 'utf8'), raw);
  assert.deepEqual(
    await readFile(
      path.join(plan.dataRoot, 'run-archive/run-a/old-generation/task/artifacts/manifest.json'),
    ),
    opaqueBytes,
  );
  const migrated = await json(path.join(plan.dataRoot, 'run-archive/run-a/manifest.json'));
  assert.ok(migrated && typeof migrated === 'object' && 'entries' in migrated);
  assert.ok(Array.isArray(migrated.entries));
  const entry = migrated.entries.find(
    (entry: { destination: string }) => entry.destination === moved,
  );
  assert.equal(
    createHash('sha256')
      .update(await readFile(moved))
      .digest('hex'),
    entry.verifiedCopy[''].split(':')[1],
  );
  assert.deepEqual(
    await readFile(path.join(plan.dataRoot, 'run-archive/run-a/old-generation/task/manifest.json')),
    nestedBytes,
  );
});

test('two archive roots merge the same run and never drop duplicate entries', async (t) => {
  const f = await fixture(t);
  const destination = path.join(f.current, 'run-a/new-generation/new.txt');
  await put(destination, 'new archive proof');
  const entry = { destination, state: 'archived', completedAt: '2026-01-02' };
  await put(path.join(f.current, 'run-a/manifest.json'), {
    runId: 'run-a',
    entries: [entry, entry],
  });
  const original = await readFile(path.join(f.current, 'run-a/manifest.json'));
  const plan = await migratePaths(f.options, 'apply');
  await assertMigrated(f, plan);
  const merged = (await json(path.join(plan.dataRoot, 'run-archive/run-a/manifest.json'))) as {
    entries: unknown[];
  };
  assert.equal(merged.entries.length, 3);
  await migratePaths(f.options, 'rollback');
  await assertLegacy(f);
  assert.deepEqual(await readFile(path.join(f.current, 'run-a/manifest.json')), original);
});

test('a bundle store already under the data root stays and its runs owner is rewritten', async (t) => {
  const f = await fixture(t);
  const data = path.join(f.root, 'volume');
  const target = path.join(data, 'run-bundles');
  const { rename } = await import('node:fs/promises');
  await mkdir(data);
  await rename(f.store.root, target);
  const binding = { ...f.store, root: target };
  await put(path.join(f.runs, 'bundle-store.json'), binding);
  await put(path.join(target, 'store.json'), binding);
  await put(path.join(f.home, 'run-bundle-retention.json'), {
    runBundleRetention: { storeRoot: target },
  });
  f.options.data = data;
  const plan = await migratePaths(f.options, 'apply');
  assert.ok(!plan.steps.some((step) => step.kind === 'move' && step.source === target));
  assert.ok(plan.stays.some((entry) => entry.path === target));
  assert.equal(
    (await openRunBundleStore({ home: f.home, runsDir: path.join(f.home, 'state/runs') })).root,
    target,
  );
  await migratePaths(f.options, 'rollback');
  assert.deepEqual(await json(path.join(target, 'store.json')), binding);
});

test('slot checkouts nested under projects remain at their original path', async (t) => {
  const f = await fixture(t);
  const repo = path.join(f.checkout, 'projects/fixture/slot');
  const runtime = path.join(repo, '.farmslot-runtime/context.json');
  await put(runtime, { repo });
  await put(path.join(f.checkout, 'pool/machine.json'), { slots: [{ id: 'slot', repo }] });
  const body = await readFile(runtime);
  const result = await migratePaths(f.options, 'apply');
  assert.ok(result.stays.some((entry) => entry.path === repo));
  assert.deepEqual(await readFile(runtime), body);
  const pool = (await json(path.join(f.home, 'pool/machine.json'))) as {
    slots: { repo: string }[];
  };
  assert.equal(pool.slots[0].repo, repo);
  await migratePaths(f.options, 'rollback');
  assert.deepEqual(await readFile(runtime), body);
});

test('home-expanded retention settings are rewritten to the new store', async (t) => {
  const f = await fixture(t);
  const { homedir } = await import('node:os');
  const root = `~/${path.relative(homedir(), f.store.root)}`;
  await put(path.join(f.home, 'run-bundle-retention.json'), {
    runBundleRetention: { storeRoot: root },
  });
  const plan = await migratePaths(f.options, 'apply');
  await assertMigrated(f, plan);
  await migratePaths(f.options, 'rollback');
  const restored = (await json(path.join(f.home, 'run-bundle-retention.json'))) as {
    runBundleRetention: { storeRoot: string };
  };
  assert.equal(restored.runBundleRetention.storeRoot, root);
});

test('migrated layout-2 account selection runs through the provider script', async (t) => {
  const f = await fixture(t);
  await put(path.join(f.home, 'provider-accounts.json'), {
    version: 1,
    accounts: { seat: { provider: 'codex', authPath: path.join(f.root, 'seat-auth.json') } },
    slotBindings: { slot: 'seat' },
  });
  await migratePaths(f.options, 'apply');
  const paths = resolveFarmPaths({ home: f.home, role: 'node', env: {} });
  const script = fileURLToPath(
    new URL('../../../../scripts/provider-account-cli.mjs', import.meta.url),
  );
  const selected = JSON.parse(
    execFileSync(process.execPath, [script, 'resolve', '--slot-id', 'slot'], {
      env: { ...process.env, FARMSLOT_HOME: f.home, FARMSLOT_CONFIG_DIR: paths.config },
      encoding: 'utf8',
    }),
  );
  assert.equal(selected.label, 'seat');
  assert.equal(selected.authPath, path.join(f.root, 'seat-auth.json'));
});

test('pass 2: availability sidecar alone discovers historical media archive root', async (t) => {
  const f = await fixture(t);
  const archive = path.join(f.root, 'historical-media');
  const payload = path.join(archive, 'run-bundle-media/digest/proof.png');
  await put(payload, 'historical image bytes');
  await put(path.join(f.home, 'run-bundles/availability/only-sidecar.json'), {
    archivedPaths: { 'proof.png': payload },
  });
  const plan = await migratePaths(f.options, 'apply');
  const moved = path.join(plan.dataRoot, 'run-archive/run-bundle-media/digest/proof.png');
  assert.deepEqual(
    await json(path.join(plan.dataRoot, 'run-bundles/availability/only-sidecar.json')),
    {
      archivedPaths: { 'proof.png': moved },
    },
  );
  assert.equal(await readFile(moved, 'utf8'), 'historical image bytes');
});
