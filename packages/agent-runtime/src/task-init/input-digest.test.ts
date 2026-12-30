import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import { copyInputTree } from './copy-tree.js';
import {
  readTaskInputDigests,
  readTaskInstallationDigests,
  taskInputDigests,
  taskInstallationDigests,
} from './input-digest.js';

function tree(t: TestContext, files = 200): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'input-digest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(path.join(source, 'nested/empty'), { recursive: true });
  for (let index = 0; index < files; index++)
    fs.writeFileSync(path.join(source, 'nested', `file-${index}`), `content ${index}`);
  fs.writeFileSync(path.join(source, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(source, 'run.sh'), 0o755);
  fs.writeFileSync(path.join(source, 'blank'), '');
  fs.writeFileSync(path.join(source, '.env'), 'SECRET=1');
  fs.symlinkSync('nested/file-1', path.join(source, 'link'));
  fs.symlinkSync('missing', path.join(source, 'dangling'));
  return source;
}

test('overlapping reads give the digests the one-at-a-time pass gives', async (t) => {
  const source = tree(t);
  // A root inside another, one given twice, a single file and a link.
  const roots = ['nested', '.', 'nested', 'run.sh', 'link'].map((name) => path.join(source, name));
  const digests = await readTaskInputDigests(roots);
  assert.deepEqual(digests, taskInputDigests(roots));
  assert.equal(digests[0], digests[2]);
  assert.equal(new Set(digests).size, 4);
  const installed = await readTaskInstallationDigests([source]);
  assert.deepEqual(installed, taskInstallationDigests([source]));
  assert.notEqual(installed[0], digests[1], 'an installation leaves credentials out');
});

test('the digest follows the tree order, not the order in which reads finish', async (t) => {
  const source = tree(t, 40);
  const read = fs.promises.readFile;
  let started = 0;
  const reads = mock.method(fs.promises, 'readFile', async (file: string) => {
    // The earlier a read starts, the later it ends.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, 40 - started++)));
    return read(file);
  });
  t.after(() => reads.mock.restore());
  assert.deepEqual(await readTaskInputDigests([source]), taskInputDigests([source]));
  assert.ok(reads.mock.callCount() > 40);
});

test('one unreadable file fails the digest once every started read has ended', async (t) => {
  const source = tree(t);
  const read = fs.promises.readFile;
  let open = 0;
  const reads = mock.method(fs.promises, 'readFile', async (file: string) => {
    open++;
    try {
      if (file.endsWith('file-3')) throw new Error('read failed');
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await read(file);
    } finally {
      open--;
    }
  });
  t.after(() => reads.mock.restore());
  await assert.rejects(readTaskInputDigests([source]), /read failed/);
  assert.equal(open, 0);
});

test('a copied tree keeps its bytes, executable modes and link targets', async (t) => {
  const source = tree(t);
  const copy = `${source}-copy`;
  const links = await copyInputTree(source, copy, (file) => path.basename(file) !== '.env');
  assert.equal(fs.existsSync(path.join(copy, '.env')), false);
  assert.deepEqual([links.length, fs.readlinkSync(path.join(copy, 'link'))], [2, 'nested/file-1']);
  assert.equal(fs.statSync(path.join(copy, 'run.sh')).mode & 0o111, 0o111);
  assert.deepEqual(taskInstallationDigests([copy]), taskInstallationDigests([source]));
});

test('a copy that fails says so after its other copies have ended', async (t) => {
  const source = tree(t);
  const copyFile = fs.promises.copyFile;
  let open = 0;
  const copies = mock.method(
    fs.promises,
    'copyFile',
    async (from: string, to: string, mode?: number) => {
      open++;
      try {
        if (from.endsWith('file-3')) throw new Error('copy failed');
        await copyFile(from, to, mode);
      } finally {
        open--;
      }
    },
  );
  t.after(() => copies.mock.restore());
  await assert.rejects(
    copyInputTree(source, `${source}-copy`, () => true),
    /copy failed/,
  );
  assert.equal(open, 0);
});
