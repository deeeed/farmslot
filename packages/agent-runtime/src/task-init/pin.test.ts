import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { retainTaskInput, taskInputDigest } from './pin.js';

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
  (t) => {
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

    const retained = retainTaskInput(source, destination);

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
