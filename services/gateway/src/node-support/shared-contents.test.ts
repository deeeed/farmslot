import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { loadProjectVars } from '../core/config.js';
import { makeVars } from '../runners/test-fixtures.js';

import {
  collectNodeSupportBundle,
  ensureNodeSupportBundle,
  nodeSupportBundlePaths,
  type NodeSupportIo,
} from './ensure.js';
import { collectSupportFiles, type NodeSupportFile, sharedSupportContentCount } from './files.js';
import { seedRunnerObservabilityFixture } from './support-test-fixtures.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'shared-contents-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('trees with the same files hold each content once, until no tree has it', async (t) => {
  const dir = await tempDir(t);
  const first = path.join(dir, 'first');
  const second = path.join(dir, 'second');
  await mkdir(first);
  await writeFile(path.join(first, 'a.sh'), `echo ${dir} a\n`);
  await writeFile(path.join(first, 'b.sh'), `echo ${dir} b\n`);
  await cp(first, second, { recursive: true });
  const before = sharedSupportContentCount();

  // Held here only, so clearing an entry leaves nothing else that reaches its files.
  const held: { files: NodeSupportFile[] }[] = [];
  const collect = async (index: number, root: string) => {
    held[index] = { files: await collectSupportFiles(root, 'scripts') };
  };
  const checkBytes = () => {
    for (const file of held.flatMap(({ files }) => files))
      assert.equal(sha256(Buffer.from(file.contentBase64, 'base64')), file.sha256);
  };
  await collect(0, first);
  await collect(1, second);
  assert.equal(sharedSupportContentCount(), before + 2);

  // An edit reaches the tree that has it; the other keeps the bytes it was hashed from.
  await writeFile(path.join(second, 'a.sh'), 'echo edited\n');
  await collect(1, second);
  assert.equal(sharedSupportContentCount(), before + 3);
  checkBytes();

  const settled = async (count: number) => {
    for (let i = 0; i < 20 && sharedSupportContentCount() !== count; i++) {
      gc();
      await delay(5);
    }
    assert.equal(sharedSupportContentCount(), count);
  };
  held[0].files = [];
  await settled(before + 2);
  held[1].files = [];
  await settled(before);
});

test('forty trees with the same file hold the memory of one encoded copy', async (t) => {
  const dir = await tempDir(t);
  // Small enough that V8 keeps the encoded string on its own heap.
  await writeFile(path.join(dir, 'large.bin'), randomBytes(256 * 1024));
  const heldBytes = () => {
    gc();
    return process.memoryUsage().heapUsed;
  };
  const held = [await collectSupportFiles(dir, 'scripts')];
  const one = heldBytes();
  for (let tree = 1; tree < 40; tree += 1) held.push(await collectSupportFiles(dir, 'scripts'));
  const grown = heldBytes() - one;
  const encoded = held[0][0].contentBase64.length;
  assert(grown < 3 * encoded, `39 more trees hold ${(grown / encoded).toFixed(1)} more copies`);
});

test('an upload sends the bytes its manifest names while the checkout changes, disappears and the node drops', async (t) => {
  const dir = await tempDir(t);
  const root = path.join(dir, 'checkout');
  const home = path.join(dir, 'node-home');
  await mkdir(home);
  for (const [file, content] of [
    ['CLAUDE.md', '# Disposable checkout\n'],
    ['services/gateway/package.json', '{}'],
    ['scripts/dev.sh', ''],
    ['scripts/write-runtime-context.sh', '#!/bin/sh\n'],
    ['scripts/lib/resolve-farmslot-cli.sh', '#!/bin/sh\n'],
    [
      'projects/shared/project.json',
      JSON.stringify({
        name: 'shared',
        qa: {
          default_profile: 'smoke',
          profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
        },
      }),
    ],
    ['pool/box.json', '{"machine":"box"}'],
  ]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  await seedRunnerObservabilityFixture(root);
  const environment = {
    FARMSLOT_ROOT: root,
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  };
  const previous = Object.keys(environment).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [name, value] of previous)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const projectVars = await loadProjectVars('shared');
  const paths = nodeSupportBundlePaths('shared', projectVars.projectJson);
  const collected = await collectNodeSupportBundle('shared', paths);

  let requests = 0;
  const io: NodeSupportIo = {
    retentionReferences: async () => ({ selectionPaths: [], runHashes: [] }),
    exec: async (_vars, command) => {
      const env = { ...process.env, HOME: home };
      const result = await promisify(execFile)('/bin/sh', ['-c', command], { env });
      return { exitCode: 0, ...result };
    },
    fileExists: async (_vars, file) =>
      readFile(file).then(
        () => true,
        () => false,
      ),
    readFile: async (_vars, file) => readFile(file, 'utf8'),
    writeFile: async (_vars, file, data) => writeFile(file, data),
    writeFiles: async (_vars, base, files) => {
      requests += 1;
      if (requests === 1)
        await writeFile(path.join(root, 'scripts/write-runtime-context.sh'), '#!/bin/sh\n# new\n');
      if (requests === 2) await rm(path.join(root, 'packages'), { recursive: true });
      if (requests === 3) throw new Error('node connection dropped');
      if (requests === 4) await rm(root, { recursive: true });
      await delay(5);
      for (const file of files) {
        const target = path.join(base, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(file.content, 'base64'));
        // As the node does: the umask must not change the mode the manifest names.
        if (file.mode !== undefined) await chmod(target, file.mode);
      }
    },
  };
  const vars = makeVars({
    machine: 'remote',
    host: 'remote.invalid',
    projectName: 'shared',
    remoteRepo: path.join(home, 'slot'),
  });
  // Small requests, so the checkout changes between requests of one upload.
  const deliver = () =>
    ensureNodeSupportBundle(vars, '.agent', {
      projectVars,
      io,
      collected,
      verify: 'full',
      uploadChunkBytes: 32 * 1024,
    });

  await assert.rejects(deliver(), /node connection dropped/);
  gc();
  const state = await deliver();
  assert(requests > 4, 'the upload outlives the checkout, which is gone by the fourth request');
  assert.equal(state?.published, true);
  assert.equal(state?.hash, collected.manifest.hash);
  for (const file of collected.manifest.files)
    assert.equal(sha256(await readFile(path.join(state!.supportDir, file.path))), file.sha256);
});
