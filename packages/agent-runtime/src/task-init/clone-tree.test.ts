import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { cloneInputTree } from './clone-tree.js';
import { readTaskInputDigests, taskInputDigest } from './input-digest.js';
import { removeTaskPinTreeSync, retainInstalledTree, retainTaskInput } from './pin.js';

const darwin = process.platform === 'darwin';
const cloneOnly = { skip: darwin ? false : 'directory clones need macOS' };

/** An installed tree with everything a retained copy changes or leaves out. */
function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clone-tree-')));
  t.after(() => removeTaskPinTreeSync(root));
  const source = path.join(root, 'source');
  const write = (file: string, content: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), content, { mode });
  };
  write('bin/cli.js', '#!/usr/bin/env node\n', 0o755);
  write('lib/deep/a.txt', 'one');
  write('skills/SKILL.md', 'read me', 0o400);
  write('.git/HEAD', 'ref');
  write('lib/.npmrc', 'token');
  write('.env.local', 'secret');
  write('.env.example', 'kept');
  write('private/blind.ts', 'denied');
  fs.symlinkSync('bin/cli.js', path.join(source, 'relative'));
  fs.symlinkSync(path.join(source, 'lib'), path.join(source, 'absolute'));
  fs.chmodSync(path.join(source, 'skills'), 0o500);
  const excluded = [path.join(source, 'private/blind.ts')];
  const cloneMemo = path.join(root, '.cli-digest.json');
  let copies = 0;
  return {
    root,
    source,
    cloneMemo,
    retain: () =>
      retainInstalledTree(source, path.join(root, `copy-${copies++}`), excluded, cloneMemo),
    plain: () => retainTaskInput(source, path.join(root, `copy-${copies++}`), excluded),
  };
}

/** Counts the files read under `root`: what hashing costs. */
function countFileReads(t: TestContext, root: string) {
  const reads = { count: 0 };
  const count = (file: unknown) => {
    if (String(file).startsWith(root) && !String(file).endsWith('.json')) reads.count++;
  };
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFileSync>) => {
    count(args[0]);
    return readFileSync(...args);
  });
  const readFile = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', (...args: Parameters<typeof readFile>) => {
    count(args[0]);
    return readFile(...args);
  });
  return reads;
}

test('a cloned installation equals the filtered copy', cloneOnly, async (t) => {
  const { source, retain, plain, cloneMemo } = fixture(t);
  const cloned = await retain();
  assert.ok(fs.existsSync(cloneMemo), 'the clone path ran');
  assert.equal(cloned.sha256, (await plain()).sha256);
  assert.equal(taskInputDigest(cloned.path), cloned.sha256);
  assert.deepEqual(fs.readdirSync(cloned.path).sort(), [
    '.env.example',
    'absolute',
    'bin',
    'lib',
    'private',
    'relative',
    'skills',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(cloned.path, 'lib')), ['deep']);
  assert.deepEqual(fs.readdirSync(path.join(cloned.path, 'private')), []);
  assert.equal(fs.readlinkSync(path.join(cloned.path, 'absolute')), 'lib');
  assert.equal(fs.lstatSync(path.join(cloned.path, 'skills')).mode & 0o777, 0o700);
  assert.equal(fs.lstatSync(path.join(source, 'skills')).mode & 0o777, 0o500);
  assert.ok(fs.existsSync(path.join(source, 'private/blind.ts')), 'the source is untouched');
});

test(
  'an unchanged installation is cloned again without reading its files',
  cloneOnly,
  async (t) => {
    const { root, retain } = fixture(t);
    const first = await retain();
    const reads = countFileReads(t, root);
    const second = await retain();
    assert.equal(reads.count, 0);
    t.mock.restoreAll();
    assert.equal(second.sha256, first.sha256);
    assert.equal(taskInputDigest(second.path), first.sha256);
  },
);

test(
  'a changed installation is hashed again, even at the same size and time',
  cloneOnly,
  async (t) => {
    const { source, retain } = fixture(t);
    const first = await retain();
    const file = path.join(source, 'lib/deep/a.txt');
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(file, 'two');
    fs.utimesSync(file, atime, mtime);
    const second = await retain();
    assert.notEqual(second.sha256, first.sha256);
    assert.equal(taskInputDigest(second.path), second.sha256);
  },
);

test(
  'a source changed while it is cloned falls back to the filtered copy',
  cloneOnly,
  async (t) => {
    const { source, cloneMemo, retain } = fixture(t);
    const lstatSync = fs.lstatSync;
    let walks = 0;
    // The source root is looked at again only once the clone exists.
    t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof lstatSync>) => {
      if (args[0] === source && ++walks === 2) {
        fs.writeFileSync(path.join(source, '.env'), 'secret');
        fs.writeFileSync(path.join(source, 'late'), 'kept');
      }
      return lstatSync(...args);
    });
    const copied = await retain();
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(path.join(copied.path, 'late'), 'utf8'), 'kept');
    assert.equal(fs.existsSync(path.join(copied.path, '.env')), false);
    assert.equal(taskInputDigest(copied.path), copied.sha256);
    assert.equal(fs.existsSync(cloneMemo), false);
  },
);

test('a file removed during either walk falls back to the filtered copy', cloneOnly, async (t) => {
  for (const removedIn of [1, 2]) {
    const { source, cloneMemo, retain } = fixture(t);
    const file = path.join(source, 'lib/deep/a.txt');
    const lstatSync = fs.lstatSync;
    let walks = 0;
    const lstat = t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof lstatSync>) => {
      // Listed by now, and gone before it is looked at.
      if (args[0] === file && ++walks === removedIn) fs.rmSync(file);
      return lstatSync(...args);
    });
    const copied = await retain();
    lstat.mock.restore();
    assert.deepEqual(fs.readdirSync(path.join(copied.path, 'lib/deep')), []);
    assert.equal(fs.existsSync(cloneMemo), false);
  }
});

test(
  'a link naming an excluded file in another case is refused as before',
  cloneOnly,
  async (t) => {
    const { source, retain, plain } = fixture(t);
    fs.symlinkSync('.ENV.LOCAL', path.join(source, 'alias'));
    if (!fs.existsSync(path.join(source, 'alias'))) return t.skip('this volume respects case');
    await assert.rejects(() => plain());
    await assert.rejects(() => retain());
  },
);

test('a memo that cannot be saved leaves no staging file', cloneOnly, async (t) => {
  const { root, cloneMemo, retain } = fixture(t);
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof renameSync>) => {
    if (args[1] === cloneMemo) throw new Error('disk full');
    renameSync(...args);
  });
  await assert.rejects(() => retain(), /disk full/);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith('.cli-digest')),
    [],
  );
});

test('other exclusions or a damaged memo never reuse a digest', cloneOnly, async (t) => {
  const { root, source, cloneMemo, retain } = fixture(t);
  const narrow = await retain();
  const wide = await retainInstalledTree(source, path.join(root, 'wide'), [], cloneMemo);
  assert.notEqual(wide.sha256, narrow.sha256);
  assert.equal(taskInputDigest(wide.path), wide.sha256);
  await retain();
  const memo = JSON.parse(fs.readFileSync(cloneMemo, 'utf8'));
  for (const damaged of ['{"sha256":', JSON.stringify({ ...memo, sha256: wide.sha256 })]) {
    fs.writeFileSync(cloneMemo, damaged);
    assert.equal((await retain()).sha256, narrow.sha256);
  }
});

test('a volume or platform without clones makes the filtered copy', async (t) => {
  const { root, retain, plain, cloneMemo } = fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const copied = await retain();
  assert.equal(fs.existsSync(cloneMemo), false);
  assert.equal(copied.sha256, (await plain()).sha256);
  assert.equal(taskInputDigest(copied.path), copied.sha256);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith('.')),
    [],
  );
});

test('a clone that fails is reported and not remembered', cloneOnly, async (t) => {
  const { root, source, cloneMemo } = fixture(t);
  const copy = path.join(root, 'copy');
  // clonefile refuses a destination that exists.
  fs.mkdirSync(copy);
  assert.equal(
    await cloneInputTree(
      source,
      copy,
      () => false,
      async (root) => (await readTaskInputDigests([root]))[0]!,
      cloneMemo,
    ),
    undefined,
  );
  assert.equal(fs.existsSync(cloneMemo), false);
});

test('a link out of the installation is refused as before', async (t) => {
  const { root, source, retain } = fixture(t);
  fs.writeFileSync(path.join(root, 'outside'), 'x');
  fs.symlinkSync(path.join(root, 'outside'), path.join(source, 'escape'));
  await assert.rejects(() => retain(), /dependency outside its installation/);
});
