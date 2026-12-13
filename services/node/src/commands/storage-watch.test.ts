import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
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

for (const checkout of ['', '/slot'])
  test(
    `a checkout at ${checkout || "its volume's root"} is reported when the volume comes back and goes away`,
    { skip: process.platform !== 'darwin' },
    (t) => {
      const volume = `/Volumes/farmslot-watched-${process.pid}`;
      const repo = `${volume}${checkout}`;
      let mounted = false;
      const watched = new Map<string, () => void>();
      // Only the mount itself is faked: attaching a real disk image takes seconds.
      const statSync = fs.statSync;
      t.mock.method(fs, 'statSync', (target: fs.PathLike, options?: fs.StatSyncOptions) =>
        mounted && target === volume
          ? { dev: -1, isDirectory: (): boolean => true }
          : statSync(target, options),
      );
      t.mock.method(fs, 'watchFile', (target: string, _options: object, listener: () => void) =>
        watched.set(target, listener),
      );
      t.mock.method(fs, 'unwatchFile', (target: string) => watched.delete(target));
      syncBuiltinESMExports();
      t.after(() => {
        stopStorageWatch();
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });

      const reports: string[][] = [];
      const initial = startStorageWatch([repo], ({ unavailable }) =>
        reports.push(unavailable.map((loss) => loss.path)),
      );
      assert.equal(initial.unavailable[0]?.path, repo);
      assert.deepEqual([...watched.keys()], [volume]);
      for (mounted of [true, false]) watched.get(volume)!();
      assert.deepEqual(reports, [[], [repo]]);
      stopStorageWatch();
      assert.equal(watched.size, 0);
    },
  );
