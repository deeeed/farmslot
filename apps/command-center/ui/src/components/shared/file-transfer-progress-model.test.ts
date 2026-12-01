import assert from 'node:assert/strict';
import test from 'node:test';

import type { FileTransferProgress } from '@farmslot/protocol';

import {
  FILE_TRANSFER_RETENTION_MS,
  filterGlobalFileTransfers,
  formatTransferBytes,
  GLOBAL_DONE_RETENTION_MS,
  GLOBAL_TRANSFER_MIN_BYTES,
  GLOBAL_TRANSFER_MIN_DURATION_MS,
  nextGlobalTransferVisibilityChangeMs,
  pruneFileTransfers,
  summarizeGlobalFileTransfers,
  transferPercent,
  upsertFileTransfer,
} from './file-transfer-progress-model.js';

function progress(
  partial: Partial<FileTransferProgress> & { transferId: string },
): FileTransferProgress {
  return {
    path: '/tmp/x.bin',
    phase: 'mirror',
    bytesTransferred: 0,
    totalBytes: 100,
    state: 'running',
    ...partial,
  };
}

test('upsertFileTransfer inserts, updates by transferId, and preserves startedAt', () => {
  const a = progress({ transferId: 'a', bytesTransferred: 10 });
  const b = progress({ transferId: 'b', bytesTransferred: 20 });
  let entries = upsertFileTransfer([], a, 100);
  entries = upsertFileTransfer(entries, b, 200);
  entries = upsertFileTransfer(entries, progress({ transferId: 'a', bytesTransferred: 50 }), 350);
  assert.equal(entries.length, 2);
  const entryA = entries.find((e) => e.transferId === 'a');
  assert.equal(entryA?.bytesTransferred, 50);
  assert.equal(entryA?.startedAt, 100);
  assert.equal(entryA?.updatedAt, 350);
});

test('pruneFileTransfers keeps running and recent terminal rows', () => {
  const entries = [
    { ...progress({ transferId: 'run', state: 'running' }), updatedAt: 0 },
    { ...progress({ transferId: 'old', state: 'done' }), updatedAt: 0 },
    { ...progress({ transferId: 'new', state: 'failed' }), updatedAt: 9_500 },
  ];
  const pruned = pruneFileTransfers(entries, 10_000, 8_000);
  assert.deepEqual(
    pruned.map((e) => e.transferId),
    ['run', 'new'],
  );
});

test('transferPercent and formatTransferBytes are determinate', () => {
  assert.equal(transferPercent({ bytesTransferred: 50, totalBytes: 100 }), 50);
  assert.equal(transferPercent({ bytesTransferred: 0, totalBytes: 0 }), 0);
  assert.match(formatTransferBytes(2048), /KiB/);
  assert.match(formatTransferBytes(3 * 1024 * 1024), /MiB/);
});

test('fleeting small sync (< 256 KiB and < 300ms) never surfaces in global top-bar pill', () => {
  let entries = upsertFileTransfer(
    [],
    progress({ transferId: 'tiny', totalBytes: 4096, bytesTransferred: 1024, state: 'running' }),
    1_000,
  );
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_000), []);
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_250), []);

  // Finishes after 120ms (< 300ms) — still never pops open even after 300ms has passed.
  entries = upsertFileTransfer(
    entries,
    progress({ transferId: 'tiny', totalBytes: 4096, bytesTransferred: 4096, state: 'done' }),
    1_120,
  );
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_120), []);
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_500), []);
});

test('large running sync (>= 256 KiB) surfaces immediately and fades 3s after done', () => {
  let entries = upsertFileTransfer(
    [],
    progress({
      transferId: 'big',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: 64 * 1024,
      state: 'running',
    }),
    1_000,
  );
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_000).map((e) => e.transferId),
    ['big'],
  );

  // Completes fast (50ms), stays visible in global pill for GLOBAL_DONE_RETENTION_MS (3s).
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'big',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: GLOBAL_TRANSFER_MIN_BYTES,
      state: 'done',
    }),
    1_050,
  );
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_050 + GLOBAL_DONE_RETENTION_MS - 1).map(
      (e) => e.transferId,
    ),
    ['big'],
  );
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_050 + GLOBAL_DONE_RETENTION_MS), []);

  // Store-level pruning still retains the done row for 30s (for inline run-detail views).
  assert.equal(pruneFileTransfers(entries, 1_050 + GLOBAL_DONE_RETENTION_MS).length, 1);
});

test('sustained small sync (>= 300ms) surfaces in global pill and fades 3s after done', () => {
  let entries = upsertFileTransfer(
    [],
    progress({ transferId: 'slow-small', totalBytes: 1024, bytesTransferred: 512 }),
    1_000,
  );
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_000), []);
  assert.equal(
    nextGlobalTransferVisibilityChangeMs(entries, 1_050),
    GLOBAL_TRANSFER_MIN_DURATION_MS - 50,
  );

  // At 300ms it surfaces without requiring another event.
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_000 + GLOBAL_TRANSFER_MIN_DURATION_MS).map(
      (e) => e.transferId,
    ),
    ['slow-small'],
  );

  // Completes at 400ms; remains visible for 3s then fades.
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'slow-small',
      totalBytes: 1024,
      bytesTransferred: 1024,
      state: 'done',
    }),
    1_400,
  );
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_400 + GLOBAL_DONE_RETENTION_MS - 1).map(
      (e) => e.transferId,
    ),
    ['slow-small'],
  );
  assert.equal(nextGlobalTransferVisibilityChangeMs(entries, 2_000), 2_400);
  assert.deepEqual(filterGlobalFileTransfers(entries, 1_400 + GLOBAL_DONE_RETENTION_MS), []);
});

test('failed and cancelled transfers always surface immediately and stay retained for 30s', () => {
  let entries = upsertFileTransfer(
    [],
    progress({
      transferId: 'err',
      totalBytes: 128,
      state: 'failed',
      error: 'permission denied',
    }),
    2_000,
  );
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'stop',
      totalBytes: 64,
      state: 'cancelled',
    }),
    2_000,
  );

  assert.deepEqual(
    filterGlobalFileTransfers(entries, 2_000).map((e) => e.transferId),
    ['err', 'stop'],
  );
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 2_000 + FILE_TRANSFER_RETENTION_MS - 1).map(
      (e) => e.transferId,
    ),
    ['err', 'stop'],
  );
  assert.deepEqual(filterGlobalFileTransfers(entries, 2_000 + FILE_TRANSFER_RETENTION_MS), []);
});

test('global filter suppresses non-failed child transfers and summarizes pill tones', () => {
  let entries = upsertFileTransfer(
    [],
    progress({
      transferId: 'parent',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES * 2,
      bytesTransferred: GLOBAL_TRANSFER_MIN_BYTES,
      state: 'running',
    }),
    1_000,
  );
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'child-ok',
      parentTransferId: 'parent',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: GLOBAL_TRANSFER_MIN_BYTES,
      state: 'running',
    }),
    1_000,
  );
  const visible = filterGlobalFileTransfers(entries, 1_000);
  assert.deepEqual(
    visible.map((e) => e.transferId),
    ['parent'],
  );
  assert.deepEqual(summarizeGlobalFileTransfers(visible), {
    tone: 'running',
    label: 'Syncing 50%',
    runningCount: 1,
    failedCount: 0,
    cancelledCount: 0,
    doneCount: 0,
  });

  // Non-failed child transfers never schedule visibility timers in nextGlobalTransferVisibilityChangeMs.
  const withSmallChild = upsertFileTransfer(
    entries,
    progress({
      transferId: 'child-small',
      parentTransferId: 'parent',
      totalBytes: 128,
      state: 'running',
    }),
    1_000,
  );
  assert.equal(nextGlobalTransferVisibilityChangeMs(withSmallChild, 1_000), null);

  // Adding a second running transfer switches pill to count summary.
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'second',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: 0,
      state: 'running',
    }),
    1_000,
  );
  assert.deepEqual(summarizeGlobalFileTransfers(filterGlobalFileTransfers(entries, 1_000)), {
    tone: 'running',
    label: '2 syncing',
    runningCount: 2,
    failedCount: 0,
    cancelledCount: 0,
    doneCount: 0,
  });

  // A failed child entry surfaces immediately and elevates pill tone to failed.
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'child-fail',
      parentTransferId: 'parent',
      totalBytes: 100,
      state: 'failed',
      error: 'disk full',
    }),
    1_000,
  );
  assert.equal(
    summarizeGlobalFileTransfers(filterGlobalFileTransfers(entries, 1_000))?.tone,
    'failed',
  );
  assert.match(
    summarizeGlobalFileTransfers(filterGlobalFileTransfers(entries, 1_000))?.label ?? '',
    /2 syncing · 1 failed/,
  );

  // Only a single failed transfer shows red Sync failed.
  const failedOnly = upsertFileTransfer(
    [],
    progress({ transferId: 'only-fail', totalBytes: 64, state: 'failed' }),
    1_000,
  );
  assert.deepEqual(summarizeGlobalFileTransfers(filterGlobalFileTransfers(failedOnly, 1_000)), {
    tone: 'failed',
    label: 'Sync failed',
    runningCount: 0,
    failedCount: 1,
    cancelledCount: 0,
    doneCount: 0,
  });

  // Cancelled transfers summarize distinctly from failures with a neutral cancelled tone.
  const singleCancelled = upsertFileTransfer(
    [],
    progress({ transferId: 'only-cancel', totalBytes: 64, state: 'cancelled' }),
    1_000,
  );
  assert.deepEqual(
    summarizeGlobalFileTransfers(filterGlobalFileTransfers(singleCancelled, 1_000)),
    {
      tone: 'cancelled',
      label: 'Sync cancelled',
      runningCount: 0,
      failedCount: 0,
      cancelledCount: 1,
      doneCount: 0,
    },
  );
  const twoCancelled = upsertFileTransfer(
    singleCancelled,
    progress({ transferId: 'second-cancel', totalBytes: 64, state: 'cancelled' }),
    1_000,
  );
  assert.deepEqual(summarizeGlobalFileTransfers(filterGlobalFileTransfers(twoCancelled, 1_000)), {
    tone: 'cancelled',
    label: '2 cancelled',
    runningCount: 0,
    failedCount: 0,
    cancelledCount: 2,
    doneCount: 0,
  });

  // A cancelled entry alongside an active running transfer does not report a failure.
  const runningPlusCancelled = upsertFileTransfer(
    singleCancelled,
    progress({
      transferId: 'active-one',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: GLOBAL_TRANSFER_MIN_BYTES / 2,
      state: 'running',
    }),
    1_000,
  );
  assert.deepEqual(
    summarizeGlobalFileTransfers(filterGlobalFileTransfers(runningPlusCancelled, 1_000)),
    {
      tone: 'running',
      label: 'Syncing 50%',
      runningCount: 1,
      failedCount: 0,
      cancelledCount: 1,
      doneCount: 0,
    },
  );
});
