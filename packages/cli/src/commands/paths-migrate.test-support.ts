/** Shared fixture and assertions for the paths-migrate test files. */
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type TestContext } from 'node:test';
import { promisify } from 'node:util';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { openRunBundleStore } from '@farmslot/run-bundle';

import { type MigrationOptions, type MigrationPlan } from './paths-migrate.js';
import { assertIsolatedHome } from './paths-migrate.test-home.js';
import { info, inventory } from './paths-migrate-io.js';
import { writeJournal } from './paths-migrate-journal.js';
import { hashForCopy } from './paths-migrate-links.js';
import { type WriteStep } from './paths-migrate-plan.js';
import { json, renderWrite } from './paths-migrate-rewrite.js';

const run = promisify(execFile);

export async function put(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}
/** Every regular file below `root`, without following links. */
export async function files(root: string): Promise<string[]> {
  if ((await info(root))?.isFile()) return [root];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}
/** The bytes a planned rewrite will produce, read before anything moves. */
export async function plannedBody(plan: MigrationPlan, step: WriteStep): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of renderWrite(plan, step, step.source)) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
export async function fixture(t: TestContext) {
  assertIsolatedHome();
  const started = performance.now();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'farm-migrate-')));
  // One hook, cleanup first: a failed duration check must never leak the fixture directory.
  t.after(async () => {
    try {
      await rm(root, { recursive: true, force: true });
    } finally {
      assert.ok(performance.now() - started < 5000, 'new migration test must stay under 5 s');
    }
  });
  const home = path.join(root, 'home');
  const checkout = path.join(root, 'checkout');
  const runs = path.join(checkout, '.runs');
  const archive = path.join(root, 'old-archive');
  const current = path.join(home, 'run-archive');
  await mkdir(home);
  await mkdir(archive);
  await mkdir(current);
  const options: MigrationOptions = {
    home,
    checkoutRoot: checkout,
    userHome: root,
    env: {
      HOME: root,
      FARMSLOT_HOME: home,
      GATEWAY_PORT: '65419',
      CANARY_HOME: path.join(root, 'canary'),
    },
  };
  const store = await openRunBundleStore({ home, runsDir: runs, create: true });
  await put(path.join(home, 'run-bundle-retention.json'), {
    runBundleRetention: { storeRoot: store.root },
  });
  const payload = path.join(archive, 'run-a/old-generation/payload.txt');
  await put(payload, 'archived proof\n');
  const manifest = path.join(archive, 'run-a/manifest.json');
  await put(manifest, {
    runId: 'run-a',
    entries: [
      {
        source: path.join(home, 'task-pins/old-pin'),
        staged: path.join(home, 'task-pins/.retention-old'),
        partial: payload + '.copy',
        destination: payload,
        store: 'task-pins',
        state: 'archived',
        completedAt: '2026-01-01',
      },
    ],
  });
  await put(path.join(runs, 'run-a.json'), {
    id: 'run-a',
    status: 'done',
    links: [{ label: 'Storage archive', url: manifest }],
  });
  await put(path.join(runs, 'run-b.json'), { id: 'run-b', status: 'cancelled' });
  await put(path.join(home, 'run-bundles/availability/digest.json'), {
    archivedPaths: { 'proof.png': payload },
  });
  await put(path.join(home, 'task-pins/pin/provenance.json'), {
    receipt: {
      pin: path.join(home, 'task-pins/pin'),
      source: { packageRoot: path.join(home, 'task-pins/pin/package') },
    },
    taskDir: path.join(home, 'task-pins/pin/task'),
  });
  await put(path.join(home, 'task-pins/pin/task/artifacts/harness-provenance.json'), {
    pin: path.join(home, 'task-pins/pin'),
  });
  await put(path.join(checkout, 'slot/.farmslot-runtime/context.json'), { checkout });
  await put(path.join(home, 'state/feedback-ledger.json'), { entries: ['learning must survive'] });
  const snapshot = new Map<string, Buffer>();
  for (const file of await files(root)) snapshot.set(file, await readFile(file));
  return {
    root,
    home,
    checkout,
    archive,
    current,
    runs,
    store,
    options,
    snapshot,
    manifest,
    payload,
  };
}
/** Persist a plan as an interrupted migration would, before its first step. */
export async function saveJournal(plan: MigrationPlan): Promise<void> {
  await mkdir(path.dirname(plan.journal), { recursive: true });
  await writeJournal(plan);
}
/** Plan every move as a copy between volumes, as if source and target were on different ones. */
export async function copyMoves(plan: MigrationPlan): Promise<void> {
  for (const step of plan.steps) if (step.kind === 'move') await hashForCopy(step);
}
/** A writable directory on another volume than the fixture, or nothing where none can be made. */
export async function secondVolume(t: TestContext): Promise<string | undefined> {
  const base = await realpath(tmpdir());
  if (process.platform === 'linux') {
    const memory = await info('/dev/shm');
    if (!memory || memory.dev === (await info(base))?.dev) return undefined;
    const root = await mkdtemp('/dev/shm/farm-migrate-');
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
  }
  if (process.platform !== 'darwin') return undefined;
  const root = await mkdtemp(path.join(base, 'farm-migrate-volume-'));
  const image = path.join(root, 'volume.dmg');
  const mount = path.join(root, 'mount');
  await mkdir(mount);
  t.after(async () => {
    if ((await info(mount))?.dev !== (await info(root))?.dev)
      await run('hdiutil', ['detach', '-force', mount]);
    await rm(root, { recursive: true, force: true });
  });
  await run('hdiutil', ['create', '-size', '32m', '-fs', 'HFS+', '-volname', 'farm', image]);
  await run('hdiutil', ['attach', '-nobrowse', '-mountpoint', mount, image]);
  return mount;
}
/** Run a real process from `entry` until the test ends. Its default package is nobody's service. */
export async function startService(
  t: TestContext,
  f: { root: string },
  options: {
    entry?: string;
    name?: string;
    args?: string[];
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  const entry = path.join(f.root, options.entry ?? 'other-install/dist/index.js');
  await put(entry, 'process.send({ ready: true }); setInterval(() => {}, 1000);');
  await put(path.join(path.dirname(entry), '../package.json'), {
    name: options.name ?? 'unrelated-service',
    type: 'commonjs',
  });
  const child = fork(entry, options.args ?? [], {
    execArgv: [],
    cwd: options.cwd,
    env: { HOME: f.root, PATH: process.env.PATH, ...options.env },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child, 'message');
  assert.ok(child.pid);
  return child.pid;
}
export type MigrationFixture = Awaited<ReturnType<typeof fixture>>;

export async function assertLegacy(f: MigrationFixture) {
  for (const [file, body] of f.snapshot) assert.deepEqual(await readFile(file), body, file);
  assert.equal(await info(path.join(f.home, 'config/instance.json')), undefined);
}
export async function assertMigrated(f: MigrationFixture, plan: MigrationPlan) {
  const paths = resolveFarmPaths({ home: f.home, role: 'gateway', env: {} });
  assert.equal(paths.layout, 2);
  assert.equal(paths.data.root, plan.dataRoot);
  assert.equal(
    (await openRunBundleStore({ home: f.home, runsDir: paths.state.runs })).root,
    paths.data.runBundles,
  );
  assert.deepEqual(
    await readFile(path.join(paths.data.runArchive, 'run-a/old-generation/payload.txt')),
    f.snapshot.get(f.payload),
  );
  const manifest = (await json(path.join(paths.data.runArchive, 'run-a/manifest.json'))) as {
    entries: { destination: string; partial: string; staged: string }[];
  };
  assert.ok(manifest.entries.every((entry) => entry.destination.startsWith(paths.data.runArchive)));
  for (const entry of manifest.entries) await readFile(entry.destination);
  const run = (await json(path.join(paths.state.runs, 'run-a.json'))) as {
    links: { url: string }[];
  };
  assert.equal(run.links[0].url, path.join(paths.data.runArchive, 'run-a/manifest.json'));
  await readFile(run.links[0].url);
  const availability = (await json(
    path.join(paths.data.runBundles, 'availability/digest.json'),
  )) as { archivedPaths: Record<string, string> };
  assert.equal(
    availability.archivedPaths['proof.png'],
    path.join(paths.data.runArchive, 'run-a/old-generation/payload.txt'),
  );
  const provenance = (await json(path.join(paths.state.taskPins, 'pin/provenance.json'))) as {
    receipt: { pin: string };
  };
  assert.equal(provenance.receipt.pin, path.join(paths.state.taskPins, 'pin'));
  const receipt = (await json(
    path.join(paths.state.taskPins, 'pin/task/artifacts/harness-provenance.json'),
  )) as { pin: string };
  assert.equal(receipt.pin, provenance.receipt.pin);
  await readFile(path.join(receipt.pin, 'provenance.json'));
  assert.deepEqual(
    await readFile(path.join(f.checkout, 'slot/.farmslot-runtime/context.json')),
    f.snapshot.get(path.join(f.checkout, 'slot/.farmslot-runtime/context.json')),
  );
  const rewritten = new Set(
    plan.steps.filter((step) => step.kind === 'write').map((step) => step.target),
  );
  for (const step of plan.steps)
    if (step.kind === 'move') {
      if (step.linksOnly) {
        // The fixture snapshot covers file contents; a rename records only the tree's links.
        for (const [relative, { kind }] of Object.entries(step.expected)) {
          const moved = await info(path.join(step.target, relative));
          assert.equal(moved?.isSymbolicLink(), kind === 'link', path.join(step.target, relative));
          assert.equal(moved?.isDirectory(), kind === 'directory');
        }
        continue;
      }
      const actual = await inventory(step.target);
      for (const [relative, expected] of Object.entries(step.expected))
        if (!rewritten.has(path.join(step.target, relative)))
          assert.deepEqual(actual[relative], expected, path.join(step.target, relative));
    }
}
