import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-queue-generation-'));
const queueFile = path.join(testDir, 'queue.json');
// A fresh legacy home: a migrated farm home ignores the file overrides below.
process.env.FARMSLOT_HOME = path.join(testDir, 'home');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = queueFile;
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
const queue = await import('./dispatch-queue.js');

test.after(() => rm(testDir, { recursive: true, force: true }));

test('a queue write started before loadQueue cannot resurrect a row the reload dropped', async () => {
  await queue.loadQueue();
  queue.addItem(
    { flowType: 'fix-bug', project: 'farmslot-farm', ticketOrPr: 'PROJ-139' },
    { kind: 'system' },
  );
  // Microtasks only: the scheduled write snapshots the row and starts writing, but no I/O completes.
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();

  // The file on disk never held the row, so a reload must come back empty.
  await queue.loadQueue();
  assert.deepEqual(queue.getQueueSnapshot(), []);

  // Once every queued write has settled, without scheduling another, the file still lacks it.
  await queue.settleQueueWrites();
  await assert.rejects(readFile(queueFile, 'utf-8'), { code: 'ENOENT' });
  await queue.loadQueue();
  assert.deepEqual(queue.getQueueSnapshot(), []);
});
