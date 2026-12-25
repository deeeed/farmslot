import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

import type { NodeSupportIo } from './ensure.js';

// Config paths are captured at import. Each test file runs in its own process.
const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'support-node-inventory-')));
after(() => rm(home, { recursive: true, force: true }));
const pool = path.join(home, 'pool');
const projects = path.join(home, 'projects');
const runs = path.join(home, 'runs');
process.env.FARMSLOT_POOL_DIR = pool;
process.env.FARMSLOT_PROJECTS_DIR = projects;
process.env.FARMSLOT_RUNS_DIR = runs;
process.env.PYTHONWARNINGS = 'error::SyntaxWarning';

const { makeRun } = await import('../run-engine/test-fixtures.js');
const { loadProjectVars, loadSlotVars } = await import('../core/config.js');
const { nodeSupportHashPath } = await import('../runners/runner-observability.js');
const { ensureNodeSupportBundle, nodeSupportBundlePaths } = await import('./ensure.js');
const { supportHash } = await import('./files.js');
const { nodeSupportInventoryCommand, parseNodeSupportInventory } =
  await import('./node-inventory.js');
const { isSupportHomeCommand, runnerObservabilityFixtureFiles } =
  await import('./support-test-fixtures.js');

const hash = (name: string) => createHash('sha256').update(name).digest('hex');
const files = await runnerObservabilityFixtureFiles();
const target = supportHash(files);
const isActivation = (command: string) => command.startsWith(': farmslot-node-support-activate');

const writeRun = (id: string, fields: Parameters<typeof makeRun>[0]) =>
  writeFile(path.join(runs, `${id}.json`), JSON.stringify(makeRun({ id, ...fields })));
const outputs = (values: Record<string, unknown>) => [
  { name: 'prepare', status: 'done' as const, outputs: values },
];

before(async () => {
  await Promise.all([
    mkdir(pool),
    mkdir(runs),
    mkdir(path.join(projects, 'fixture'), { recursive: true }),
  ]);
  await writeFile(
    path.join(pool, 'fixture.json'),
    JSON.stringify({
      machine: 'fixture',
      host: 'fixture.invalid',
      ssh_user: 'fixture',
      os: 'macos',
      platform: 'cli',
      project: 'fixture',
      slots: ['fixture-1', 'fixture-2'].map((id) => ({
        id,
        repo: path.join(home, id),
        session: id,
      })),
    }),
  );
  await writeFile(
    path.join(projects, 'fixture', 'project.json'),
    JSON.stringify({ name: 'fixture', paths: { runtime_dir: '.agent' } }),
  );
  // Most of a run history's sha256 values are evidence digests that name no bundle.
  await writeRun('history', {
    status: 'done',
    steps: outputs({
      digests: Array.from({ length: 2_000 }, (_, index) => hash(`digest-${index}`)),
      path: `/x/farmslot-node/support/${hash('by-path')}/scripts/worker.sh`,
      bare: hash('by-hash'),
    }),
  });
  await writeRun('ended', { status: 'done' });
  await writeRun('running', { status: 'blocked', slotId: 'fixture-2' });
});

/** A node home with a bundle for every way a bundle is retained, and two nothing retains. */
async function nodeHome(name: string) {
  const directory = path.join(home, name);
  const root = path.join(directory, 'farmslot-node', 'support');
  const bundle = async (id: string) => {
    await mkdir(path.join(root, id), { recursive: true });
    await writeFile(path.join(root, id, 'manifest.json'), JSON.stringify({ hash: id }));
  };
  for (const id of [
    'by-path',
    'by-hash',
    'by-other-gateway',
    'by-reader',
    'by-lock',
    'by-ended-run',
    'unreferenced',
  ])
    await bundle(hash(id));
  await bundle(target);
  for (const file of files) {
    const destination = path.join(root, target, file.relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, Buffer.from(file.contentBase64, 'base64'));
    await chmod(destination, file.mode);
  }
  await mkdir(path.join(root, '.locks', `${hash('by-lock')}.lock`), { recursive: true });
  await mkdir(path.join(root, '.readers'));
  await writeFile(
    path.join(root, '.readers', `${hash('by-reader')}.json`),
    JSON.stringify({ expiresAt: Date.now() / 1000 + 600 }),
  );
  await mkdir(path.join(root, '.active-run-references'));
  await journal(root, 'ended', 'by-ended-run');
  await journal(root, 'foreign', 'by-other-gateway', 'another-gateway');
  return { directory, root, bundle };
}

interface NodeOptions {
  /** Changes what the resolve probe printed, as a different node would. */
  resolved?: (stdout: string) => string;
  /** Between the listing and the activation. */
  beforeActivation?: () => Promise<void> | void;
}

/** Runs the gateway's own commands on a node home, and records the activations. */
function nodeIo(directory: string, options: NodeOptions = {}) {
  const activations: { bytes: number; exitCode: number }[] = [];
  const run = (command: string) =>
    new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        '/bin/sh',
        ['-c', command],
        { env: { ...process.env, HOME: directory } },
        (error, stdout, stderr) =>
          resolve({ exitCode: typeof error?.code === 'number' ? error.code : 0, stdout, stderr }),
      );
    });
  let staged = '';
  const io: NodeSupportIo = {
    exec: async (_vars, command) => {
      const activation = isActivation(command) ? command : command.startsWith('/bin/sh ') && staged;
      if (activation) await options.beforeActivation?.();
      const result = await run(command);
      if (activation)
        activations.push({ bytes: Buffer.byteLength(activation), exitCode: result.exitCode });
      return isSupportHomeCommand(command) && options.resolved
        ? { ...result, stdout: options.resolved(result.stdout) }
        : result;
    },
    fileExists: async () => true,
    readFile: async (_vars, file) => readFile(file, 'utf8'),
    writeFile: async (_vars, file, data) => {
      staged = data;
      await writeFile(file, data);
    },
    writeFiles: async () => assert.fail('the node already holds the bundle'),
  };
  return { io, activations };
}

async function activate(io: NodeSupportIo, slotId = 'fixture-1', steps: string[] = []) {
  const projectVars = await loadProjectVars('fixture');
  const manifest = {
    version: 1,
    project: 'fixture',
    hash: target,
    paths: nodeSupportBundlePaths('fixture', projectVars.projectJson),
    fileCount: files.length,
    files: [],
  };
  return ensureNodeSupportBundle(await loadSlotVars(slotId), '.agent', {
    projectVars,
    io,
    step: (_name, detail) => steps.push(detail),
    collected: { files, manifest },
  });
}

/** Everything retention decides: the bundles left and what each run journal holds. */
async function retained(root: string) {
  const bundles = (await readdir(root)).filter((name) => /^[a-f0-9]{64}$/.test(name)).sort();
  const directory = path.join(root, '.active-run-references');
  const journals: Record<string, string[]> = {};
  for (const name of (await readdir(directory)).sort()) {
    const { runId, hashes } = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
    journals[runId] = hashes;
  }
  return { bundles, journals };
}

const kept = ['by-path', 'by-hash', 'by-other-gateway', 'by-reader', 'by-lock'].map(hash);

/** Overwrites a run journal as an activation by that gateway would. */
const journal = (root: string, runId: string, id: string, scope?: string) =>
  writeFile(
    path.join(root, '.active-run-references', `${hash(runId)}.json`),
    JSON.stringify({ runId, hashes: [hash(id)], scope, generation: '0' }),
  );

test('an activation keeps every referenced bundle, prunes the rest, and sends no other hash', async () => {
  const node = await nodeHome('listed');
  const { io, activations } = nodeIo(node.directory);
  await activate(io);
  const after = await retained(node.root);
  assert.deepEqual(after.bundles, [...kept, target].sort());
  assert.deepEqual(Object.keys(after.journals).sort(), ['foreign', 'running']);
  assert.equal(activations.length, 1);
  assert.equal(activations[0].exitCode, 0);
  assert.ok(activations[0].bytes < 32_768, 'the command is sent inline, not staged');
});

test('anything but a complete inventory line is an unknown inventory', () => {
  const line = JSON.stringify({ bundles: { [target]: '1' }, runIds: ['ended'] });
  assert.deepEqual(parseNodeSupportInventory(line), {
    bundles: { [target]: '1' },
    runIds: ['ended'],
  });
  for (const other of [
    undefined,
    '',
    line.slice(0, -5),
    'null',
    '[]',
    `{"bundles":{"${target}":"1"}}`,
    `{"bundles":{"${target}":1},"runIds":[]}`,
    `{"bundles":["${target}"],"runIds":[]}`,
    '{"bundles":{},"runIds":[1]}',
  ])
    assert.equal(parseNodeSupportInventory(other), undefined, String(other));
});

test('a bundle published between the listing and the prune is never pruned', async () => {
  const node = await nodeHome('published-late');
  const { io } = nodeIo(node.directory, {
    beforeActivation: async () => {
      await node.bundle(hash('late'));
      // Listed, then pruned and published again by another gateway: it is not the one listed.
      await rename(path.join(node.root, hash('unreferenced')), path.join(node.directory, 'old'));
      await node.bundle(hash('unreferenced'));
    },
  });
  await activate(io);
  assert.deepEqual(
    (await retained(node.root)).bundles,
    [...kept, target, hash('late'), hash('unreferenced')].sort(),
  );
  // Listed as it is now, a bundle nothing references goes.
  await activate(nodeIo(node.directory).io);
  assert.deepEqual((await retained(node.root)).bundles, [...kept, target].sort());
});

test('a run journal recorded after the listing keeps its bundles', async () => {
  const node = await nodeHome('journal-late');
  await activate(nodeIo(node.directory).io);
  const file = path.join(node.root, '.active-run-references', `${hash('running')}.json`);
  const { scope } = JSON.parse(await readFile(file, 'utf8'));
  for (const id of ['one', 'two']) await node.bundle(hash(id));
  const { io } = nodeIo(node.directory, {
    beforeActivation: async () => {
      await journal(node.root, 'other-gateway-run', 'one', 'another-gateway');
      // This gateway's own run: missing from the ids sent, because the node had not listed it.
      await journal(node.root, 'own-late-run', 'two', scope);
    },
  });
  await activate(io);
  const after = await retained(node.root);
  for (const id of ['one', 'two']) assert.ok(after.bundles.includes(hash(id)), id);
  assert.deepEqual(after.journals['own-late-run'], [hash('two')]);
  // Listed now, and this gateway has no such run: the journal and its bundle go.
  await activate(nodeIo(node.directory).io);
  const next = await retained(node.root);
  assert.equal(next.journals['own-late-run'], undefined);
  assert.ok(!next.bundles.includes(hash('two')) && next.bundles.includes(hash('one')));
});

test('a connection dropped between the listing and the activation changes nothing', async () => {
  const node = await nodeHome('dropped');
  const before = await retained(node.root);
  const drop = () => {
    throw new Error('node link closed');
  };
  await assert.rejects(activate(nodeIo(node.directory, { beforeActivation: drop }).io), /closed/);
  assert.deepEqual(await retained(node.root), before);
  await activate(nodeIo(node.directory).io);
  assert.deepEqual((await retained(node.root)).bundles, [...kept, target].sort());
});

test('two activations at once leave what one after the other would', async () => {
  const node = await nodeHome('concurrent');
  const both = [nodeIo(node.directory), nodeIo(node.directory)];
  await Promise.all([activate(both[0].io, 'fixture-1'), activate(both[1].io, 'fixture-2')]);
  assert.deepEqual((await retained(node.root)).bundles, [...kept, target].sort());
  for (const slot of ['fixture-1', 'fixture-2']) {
    const { remoteRepo } = await loadSlotVars(slot);
    assert.equal(
      (await readFile(nodeSupportHashPath(remoteRepo, '.agent'), 'utf8')).trim(),
      target,
    );
  }
});

test('a node that lists nothing is selected on but keeps every bundle and journal', async () => {
  for (const [name, inventory] of [
    ['no-listing', ''],
    ['empty-listing', '\n{"bundles":{},"runIds":[]}'],
  ]) {
    const node = await nodeHome(name);
    const before = await retained(node.root);
    const steps: string[] = [];
    const resolved = (stdout: string) => `${stdout.split('\n')[0]}${inventory}`;
    await activate(nodeIo(node.directory, { resolved }).io, 'fixture-1', steps);
    const after = await retained(node.root);
    assert.deepEqual(after.bundles, before.bundles);
    // An active run's references are still captured for later activations.
    assert.deepEqual(Object.keys(after.journals).sort(), ['ended', 'foreign', 'running']);
    assert.equal(
      steps.some((step) => step.includes('did not list its bundles')),
      name === 'no-listing',
    );
  }
});

test('the inventory of a missing support root is empty; an unreadable journal gives none', async () => {
  const node = await nodeHome('inventory');
  const { io } = nodeIo(node.directory);
  const vars = await loadSlotVars('fixture-1');
  const list = async (root: string) => {
    const result = await io.exec(vars, nodeSupportInventoryCommand(root));
    assert.equal(result.exitCode, 0);
    return parseNodeSupportInventory(result.stdout.trim());
  };
  assert.deepEqual(await list('~/absent'), { bundles: {}, runIds: [] });
  assert.equal(Object.keys((await list(node.root))?.bundles ?? {}).length, 8);
  await writeFile(path.join(node.root, '.active-run-references', 'broken.json'), '{');
  assert.equal(await list(node.root), undefined);
});

const permissions = { skip: process.getuid?.() === 0 && 'root reads every directory' };

for (const directory of ['.active-run-references', '.readers'])
  test(`an unreadable ${directory} stops all pruning, listed or not`, permissions, async (t) => {
    const node = await nodeHome(`unreadable${directory}`);
    const before = await retained(node.root);
    const unreadable = path.join(node.root, directory);
    t.after(() => chmod(unreadable, 0o700));
    // Writable, so an activation still records a run's references and a reader's lease.
    const lock = () => chmod(unreadable, 0o300);
    // First unreadable only since the listing, then for the listing too.
    for (const beforeActivation of [lock, undefined]) {
      const steps: string[] = [];
      const { io, activations } = nodeIo(node.directory, { beforeActivation });
      await activate(io, 'fixture-1', steps);
      assert.equal(activations[0].exitCode, 0);
      assert.equal(
        steps.some((step) => /did not list its bundles .*PermissionError/.test(step)),
        !beforeActivation,
      );
    }
    await chmod(unreadable, 0o700);
    assert.deepEqual((await retained(node.root)).bundles, before.bundles);
    // Readable again: the same references keep the same bundles, and the rest goes.
    await activate(nodeIo(node.directory).io);
    assert.deepEqual((await retained(node.root)).bundles, [...kept, target].sort());
  });

test(
  'an unreadable publish lock keeps its bundle; an unreadable fixture fails the activation',
  permissions,
  async (t) => {
    const node = await nodeHome('unreadable-lock');
    const locks = path.join(node.root, '.locks');
    const before = await retained(node.root);
    await chmod(locks, 0);
    t.after(() => chmod(locks, 0o700));
    await activate(nodeIo(node.directory).io);
    assert.ok((await retained(node.root)).bundles.includes(hash('by-lock')));
    // A run's fixture that cannot be read may name any bundle.
    const { remoteRepo } = await loadSlotVars('fixture-2');
    const pointer = path.dirname(nodeSupportHashPath(remoteRepo, '.agent'));
    await mkdir(pointer, { recursive: true });
    await chmod(pointer, 0);
    t.after(() => chmod(pointer, 0o700));
    const other = await nodeHome('unreadable-fixture');
    await assert.rejects(activate(nodeIo(other.directory).io), /PermissionError/);
    assert.deepEqual(await retained(other.root), before);
  },
);

test('an older gateway that selects a listed bundle keeps it through a slot both gateways know', async () => {
  // An older gateway leaves no trace on the bundle it selects: only a pointer in the pool shows it.
  const select = async (selection: string) => {
    await mkdir(path.dirname(selection), { recursive: true });
    await writeFile(selection, `${hash('unreferenced')}\n`);
  };
  const shared = nodeSupportHashPath((await loadSlotVars('fixture-2')).remoteRepo, '.agent');
  for (const [name, selection, keeps] of [
    ['shared-slot', shared, true],
    ['foreign-slot', path.join(home, 'foreign', 'node-support-hash'), false],
  ] as const) {
    const node = await nodeHome(name);
    const beforeActivation = () => select(selection);
    await activate(nodeIo(node.directory, { beforeActivation }).io);
    await rm(selection);
    const { bundles } = await retained(node.root);
    assert.equal(bundles.includes(hash('unreferenced')), keeps, name);
  }
});
