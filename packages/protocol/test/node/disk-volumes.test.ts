import assert from 'node:assert/strict';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { collectDiskMetrics, collectDiskVolumes } from '../../src/node/disk-volumes.js';

test('statfs telemetry reports the real free and total bytes of a farm volume', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'disk-volumes-'));
  try {
    const [volume] = await collectDiskVolumes([dir]);
    const fs = await statfs(dir);
    assert.equal(volume.path, dir);
    assert.equal(volume.totalBytes, fs.blocks * fs.bsize);
    // Free space moves between two reads on a busy disk; a megabyte-scale window is exact enough.
    assert.ok(Math.abs(volume.freeBytes - fs.bavail * fs.bsize) < 64 * 1024 * 1024);
    assert.ok(volume.freeBytes > 0 && volume.freeBytes < volume.totalBytes);
    assert.ok(volume.usedPercent > 0 && volume.usedPercent <= 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paths on one volume collapse to one entry, and a missing path reads its parent volume', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'disk-volumes-'));
  try {
    const volumes = await collectDiskVolumes([dir, path.join(dir, 'not', 'created', 'yet')]);
    assert.equal(volumes.length, 1);
    assert.equal(volumes[0].path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('disk metrics keep diskPercent on the root volume and bytes on the tightest one', async () => {
  const metrics = await collectDiskMetrics(['/', os.tmpdir()]);
  const volumes = metrics.diskVolumes ?? [];
  assert.ok(volumes.length >= 1);
  assert.equal(metrics.diskFreeBytes, volumes[0].freeBytes);
  assert.ok(volumes.every((volume) => volume.freeBytes >= metrics.diskFreeBytes!));
  const root = volumes.find((volume) => volume.path === '/');
  assert.equal(metrics.diskPercent, root?.usedPercent);
});
