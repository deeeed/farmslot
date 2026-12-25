import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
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
const {
  NODE_SUPPORT_INVENTORY_STALE_EXIT,
  nodeSupportInventoryCommand,
  parseNodeSupportInventory,
} = await import('./node-inventory.js');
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
      late: hash('late-referenced'),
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
  const journal = (runId: string, id: string, scope?: string) =>
    writeFile(
      path.join(root, '.active-run-references', `${hash(runId)}.json`),
      JSON.stringify({ runId, hashes: [hash(id)], scope, generation: '0' }),
    );
  await journal('ended', 'by-ended-run');
  await journal('foreign', 'by-other-gateway', 'another-gateway');
  return { directory, root, bundle };
}

interface NodeOptions {
  /** Changes what the resolve probe printed, as a different node would. */
  resolved?: (stdout: string) => string;
  beforeActivation?: (attempt: number) => Promise<void> | void;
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
  let attempts = 0;
  const io: NodeSupportIo = {
    exec: async (_vars, command) => {
      const activation = isActivation(command) ? command : command.startsWith('/bin/sh ') && staged;
      if (activation) await options.beforeActivation?.(attempts++);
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

async function activate(io: NodeSupportIo, slotId = 'fixture-1') {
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

test('a node that lists its bundles prunes exactly what the full reference list prunes', async () => {
  const listed = await nodeHome('listed');
  const lists = nodeIo(listed.directory);
  await activate(lists.io);
  const expected = await retained(listed.root);
  assert.deepEqual(expected.bundles, [...kept, target].sort());
  assert.deepEqual(Object.keys(expected.journals).sort(), ['foreign', 'running']);
  assert.deepEqual(
    lists.activations.map(({ exitCode }) => exitCode),
    [0],
  );
  assert.ok(lists.activations[0].bytes < 32_768, 'the command is sent inline, not staged');

  // A node that lists nothing has unknown contents, so every reference is sent.
  const unlisted = await nodeHome('unlisted');
  const full = nodeIo(unlisted.directory, { resolved: (stdout) => stdout.split('\n')[0] });
  await activate(full.io);
  assert.deepEqual(await retained(unlisted.root), expected);
  assert.equal(full.activations.length, 1);
  assert.ok(full.activations[0].bytes > 2_000 * 64, 'every reference is sent');
});

test('anything but a complete inventory line is an unknown inventory', () => {
  const line = JSON.stringify({ bundles: [target], runIds: ['ended'] });
  assert.deepEqual(parseNodeSupportInventory(line), { bundles: [target], runIds: ['ended'] });
  for (const other of [
    undefined,
    '',
    line.slice(0, -5),
    'null',
    '[]',
    `{"bundles":["${target}"]}`,
    '{"bundles":[1],"runIds":[]}',
  ])
    assert.equal(parseNodeSupportInventory(other), undefined, String(other));
});

test('a bundle installed after the listing is judged by the full reference list', async () => {
  const node = await nodeHome('installed-late');
  const { io, activations } = nodeIo(node.directory, {
    beforeActivation: async (attempt) => {
      if (attempt > 0) return;
      await node.bundle(hash('late-referenced'));
      await node.bundle(hash('late-unreferenced'));
    },
  });
  await activate(io);
  assert.deepEqual(
    activations.map(({ exitCode }) => exitCode),
    [NODE_SUPPORT_INVENTORY_STALE_EXIT, 0],
  );
  assert.deepEqual(
    (await retained(node.root)).bundles,
    [...kept, target, hash('late-referenced')].sort(),
  );
});

test('a run journal recorded after the listing keeps its bundles', async () => {
  const node = await nodeHome('journal-late');
  const { io, activations } = nodeIo(node.directory, {
    beforeActivation: async (attempt) => {
      if (attempt > 0) return;
      await writeFile(
        path.join(node.root, '.active-run-references', `${hash('late-run')}.json`),
        JSON.stringify({ runId: 'late-run', hashes: [hash('unreferenced')], scope: 'another' }),
      );
    },
  });
  await activate(io);
  assert.equal(activations[0].exitCode, NODE_SUPPORT_INVENTORY_STALE_EXIT);
  assert.ok((await retained(node.root)).bundles.includes(hash('unreferenced')));
});

test('a refused or dropped activation changes nothing on the node', async () => {
  const node = await nodeHome('dropped');
  const before = path.join(home, 'dropped-before');
  await cp(node.root, before, { recursive: true });
  const drop = () => {
    throw new Error('node link closed');
  };
  await assert.rejects(activate(nodeIo(node.directory, { beforeActivation: drop }).io), /closed/);
  assert.deepEqual(await retained(node.root), await retained(before));

  // The connection drops between the refusal and the full list.
  const late = hash('late-referenced');
  const refused = nodeIo(node.directory, {
    beforeActivation: async (attempt) => (attempt === 0 ? node.bundle(late) : drop()),
  });
  await assert.rejects(activate(refused.io), /closed/);
  const untouched = await retained(before);
  assert.deepEqual(await retained(node.root), {
    ...untouched,
    bundles: [...untouched.bundles, late].sort(),
  });
  await activate(nodeIo(node.directory).io);
  assert.deepEqual((await retained(node.root)).bundles, [...kept, target, late].sort());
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

test('the inventory of a missing support root is empty; an unreadable journal gives none', async () => {
  const node = await nodeHome('inventory');
  const { io } = nodeIo(node.directory);
  const vars = await loadSlotVars('fixture-1');
  const list = async (root: string) => {
    const result = await io.exec(vars, nodeSupportInventoryCommand(root));
    assert.equal(result.exitCode, 0);
    return parseNodeSupportInventory(result.stdout.trim());
  };
  assert.deepEqual(await list('~/absent'), { bundles: [], runIds: [] });
  assert.equal((await list(node.root))?.bundles.length, 8);
  await writeFile(path.join(node.root, '.active-run-references', 'broken.json'), '{');
  assert.equal(await list(node.root), undefined);
});
