import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { taskInputDigest } from './input-digest.js';
import { removeTaskPinTreeSync, retainTaskInput } from './pin.js';

/**
 * A writable directory on another filesystem than os.tmpdir(), where a rename from the temp
 * staging dir fails with EXDEV. Linux CI has tmpfs /dev/shm; on macOS point
 * FARMSLOT_TEST_CROSS_DEVICE_DIR at a mounted volume (a RAM disk or external disk).
 */
function crossDeviceRoot(): string | undefined {
  const tempDevice = fs.statSync(os.tmpdir()).dev;
  for (const candidate of [process.env.FARMSLOT_TEST_CROSS_DEVICE_DIR, '/dev/shm']) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    if (fs.statSync(candidate).dev === tempDevice) continue;
    try {
      fs.accessSync(candidate, fs.constants.W_OK);
      return candidate;
    } catch {
      // Not writable for this user: try the next candidate, or skip below.
    }
  }
  return undefined;
}

const crossDevice = crossDeviceRoot();

test(
  'retainTaskInput pins into a store on another volume than the system temp directory',
  { skip: crossDevice ? false : 'no writable directory on another filesystem than TMPDIR' },
  async (t) => {
    const source = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-pin-source-')));
    const store = fs.realpathSync(fs.mkdtempSync(path.join(crossDevice!, 'task-pin-store-')));
    t.after(() => {
      fs.rmSync(source, { recursive: true, force: true });
      fs.rmSync(store, { recursive: true, force: true });
    });
    assert.notEqual(fs.statSync(source).dev, fs.statSync(store).dev);
    fs.mkdirSync(path.join(source, 'bin'));
    fs.writeFileSync(path.join(source, 'bin', 'cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.symlinkSync('bin/cli.js', path.join(source, 'cli'));
    const destination = path.join(store, '.staging-pin', 'cli');

    const retained = await retainTaskInput(source, destination);

    assert.equal(retained.path, destination);
    assert.equal(retained.sha256, taskInputDigest(destination));
    assert.equal(fs.readlinkSync(path.join(destination, 'cli')), 'bin/cli.js');
    const executable = (root: string) => fs.statSync(path.join(root, 'bin', 'cli.js')).mode & 0o111;
    assert.notEqual(executable(source), 0);
    assert.equal(executable(destination), executable(source));
    // The sibling staging dir is removed and never collides with the destination.
    assert.deepEqual(fs.readdirSync(path.dirname(destination)), ['cli']);
  },
);

const modeOf = (file: string): number => fs.lstatSync(file).mode & 0o777;

/** A staged skills bundle as the gateway writes it: 0500 directories, 0400 files, one link. */
function readOnlyFixture(t: TestContext, volume?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'task-pin-readonly-')));
  const previousTmp = process.env.TMPDIR;
  // A private umask, as on the farm hosts, exposes a copy that drops group and other exec bits.
  const previousUmask = process.umask(0o077);
  t.after(() => {
    process.umask(previousUmask);
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    removeTaskPinTreeSync(root);
    removeTaskPinTreeSync(store);
  });
  const source = path.join(root, 'source');
  const temp = path.join(root, 'tmp');
  const store = fs.mkdtempSync(path.join(volume ?? root, 'store-'));
  const nested = path.join(source, 'dev', 'skill');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(nested, 'SKILL.md'), 'read me\n', { mode: 0o400 });
  fs.writeFileSync(path.join(nested, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(nested, 'run.sh'), 0o555);
  fs.symlinkSync('skill/SKILL.md', path.join(source, 'dev', 'link'));
  for (const directory of [nested, path.dirname(nested), source]) fs.chmodSync(directory, 0o500);
  // Private temp directory, so a leftover staging tree is visible.
  process.env.TMPDIR = temp;
  return { root, source, temp, store, destination: path.join(store, 'bundle') };
}

/** Fail renames out of the temp directory as a second volume would; CI often has only one. */
function simulateCrossDevice(t: TestContext, temp: string) {
  const rename = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).startsWith(temp) && !String(to).startsWith(temp))
      throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
    rename(from, to);
  });
}

for (const volumes of ['one volume', 'simulated volumes', 'real volumes'] as const)
  test(
    `retainTaskInput pins a read-only tree on ${volumes} and leaves no staging`,
    { skip: volumes === 'real volumes' && !crossDevice },
    async (t) => {
      const { source, temp, store, destination } = readOnlyFixture(
        t,
        volumes === 'real volumes' ? crossDevice : undefined,
      );
      const renames = volumes === 'simulated volumes' ? simulateCrossDevice(t, temp) : undefined;

      const retained = await retainTaskInput(source, destination);

      // The staged copy was refused once, then the sibling copy moved into place.
      if (renames) assert.equal(renames.mock.callCount(), 2);
      assert.equal(retained.sha256, taskInputDigest(source));
      assert.equal(taskInputDigest(destination), taskInputDigest(source));
      const skill = path.join(destination, 'dev', 'skill');
      for (const directory of [destination, path.dirname(skill), skill])
        assert.equal(modeOf(directory), 0o700);
      assert.equal(modeOf(path.join(skill, 'SKILL.md')), 0o400);
      assert.equal(modeOf(path.join(skill, 'run.sh')), 0o555);
      assert.equal(fs.readlinkSync(path.join(destination, 'dev', 'link')), 'skill/SKILL.md');
      assert.equal(modeOf(path.join(source, 'dev')), 0o500);
      assert.deepEqual(fs.readdirSync(temp), []);
      assert.deepEqual(fs.readdirSync(store), ['bundle']);
    },
  );

for (const name of ['staging', 'sibling'] as const)
  test(`a copy that fails after writing read-only directories leaves no ${name} tree`, async (t) => {
    const { source, temp, store, destination } = readOnlyFixture(t);
    simulateCrossDevice(t, temp);
    // The staged copy writes files one by one; the sibling copy on the store's volume is one call.
    if (name === 'staging')
      t.mock.method(fs.promises, 'copyFile', async () => {
        throw new Error('disk full');
      });
    else {
      const copy = fs.cpSync;
      t.mock.method(fs, 'cpSync', (from: string, to: string, options: fs.CopySyncOptions) => {
        copy(from, to, options);
        throw new Error('disk full');
      });
    }

    await assert.rejects(() => retainTaskInput(source, destination), /disk full/);

    assert.deepEqual(fs.readdirSync(temp), []);
    assert.deepEqual(fs.readdirSync(store), []);
  });

test('removeTaskPinTreeSync removes read-only trees and never touches symlink targets', (t) => {
  const { root, source } = readOnlyFixture(t);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'keep', { mode: 0o400 });
  const tree = path.join(root, 'tree');
  fs.cpSync(source, tree, { recursive: true, verbatimSymlinks: true });
  fs.chmodSync(tree, 0o700);
  fs.symlinkSync(outside, path.join(tree, 'directory-link'));
  fs.symlinkSync(path.join(outside, 'keep'), path.join(tree, 'file-link'));
  const rootLink = path.join(root, 'root-link');
  fs.symlinkSync(outside, rootLink);
  fs.chmodSync(tree, 0o500);
  fs.chmodSync(outside, 0o500);

  removeTaskPinTreeSync(tree);
  removeTaskPinTreeSync(rootLink);
  removeTaskPinTreeSync(path.join(root, 'missing'));

  assert.equal(fs.existsSync(tree), false);
  assert.equal(fs.readdirSync(root).includes('root-link'), false);
  assert.equal(modeOf(outside), 0o500);
  assert.equal(modeOf(path.join(outside, 'keep')), 0o400);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'keep');
});
