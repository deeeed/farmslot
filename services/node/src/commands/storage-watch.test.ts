import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startStorageWatch, stopStorageWatch } from './storage-watch.js';

test(
  'a node names the checkouts whose volume is not mounted',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const mounted = await mkdtemp(path.join(os.tmpdir(), 'storage-watch-'));
    t.after(() => rm(mounted, { recursive: true, force: true }));
    t.after(stopStorageWatch);
    const volume = `/Volumes/farmslot-missing-${process.pid}`;
    const report = startStorageWatch([mounted, `${volume}/slot`], () =>
      assert.fail('nothing changed'),
    );
    assert.equal(report.unavailable.length, 1);
    assert.equal(report.unavailable[0]!.path, `${volume}/slot`);
    assert.equal(report.unavailable[0]!.volume, volume);
    assert.match(report.unavailable[0]!.error, /is not mounted/);
    assert.deepEqual(startStorageWatch([mounted], () => {}).unavailable, []);
  },
);
