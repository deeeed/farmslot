import assert from 'node:assert/strict';
import test from 'node:test';

import type { FileTransferProgress } from '@farmslot/protocol';

import {
  clearCompletedFileTransferEntries,
  type FileTransferUiEntry,
  filterGlobalFileTransfers,
  filterTransfersForRun,
  filterVisibleTransferEntries,
  formatPipelineTransferMeta,
  GLOBAL_DONE_RETENTION_MS,
  GLOBAL_TRANSFER_MIN_BYTES,
  transferForPipelineNode,
  upsertFileTransfer,
} from './file-transfer-progress-model.js';

// Pure helpers only — do not import the store module (it pulls the browser gateway).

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

test('formatPipelineTransferMeta shows percent and multi-file counts', () => {
  const entry: FileTransferUiEntry = {
    ...progress({
      transferId: 't1',
      label: 'artifacts',
      bytesTransferred: 40,
      totalBytes: 100,
      filesCompleted: 2,
      filesTotal: 5,
      state: 'running',
    }),
    updatedAt: 1,
  };
  assert.match(formatPipelineTransferMeta(entry), /40%/);
  assert.match(formatPipelineTransferMeta(entry), /2\/5f/);
});

test('filterTransfersForRun is strict — excludes unscoped transfers', () => {
  let entries = upsertFileTransfer([], progress({ transferId: 'a', runId: 'run-1' }), 1);
  entries = upsertFileTransfer(entries, progress({ transferId: 'b', runId: 'run-2' }), 2);
  entries = upsertFileTransfer(entries, progress({ transferId: 'c' }), 3);
  const forRun1 = filterTransfersForRun(entries, 'run-1');
  assert.equal(forRun1.length, 1);
  assert.equal(forRun1[0]?.transferId, 'a');
  assert.deepEqual(
    filterTransfersForRun(entries, null)
      .map((e) => e.transferId)
      .sort(),
    ['a', 'b', 'c'],
  );
});

test('transferForPipelineNode separates package-refresh from finalize', () => {
  const mirror: FileTransferUiEntry = {
    ...progress({
      transferId: 'm',
      phase: 'mirror',
      label: 'artifacts',
      state: 'running',
      runId: 'r',
    }),
    updatedAt: 1,
  };
  const upload: FileTransferUiEntry = {
    ...progress({
      transferId: 'u',
      phase: 'upload',
      label: 'attach.png',
      state: 'running',
      runId: 'r',
    }),
    updatedAt: 3,
  };
  assert.equal(transferForPipelineNode(mirror, 'package-refresh')?.transferId, 'm');
  assert.equal(transferForPipelineNode(mirror, 'finalize'), null);
  assert.equal(transferForPipelineNode(upload, 'package-refresh'), null);
  assert.equal(transferForPipelineNode(upload, 'finalize')?.transferId, 'u');
});

test('formatPipelineTransferMeta reports failed and cancelled', () => {
  assert.equal(
    formatPipelineTransferMeta({
      ...progress({ transferId: 'f', state: 'failed' }),
      updatedAt: 1,
    }),
    'failed',
  );
  assert.equal(
    formatPipelineTransferMeta({
      ...progress({ transferId: 'c', state: 'cancelled' }),
      updatedAt: 1,
    }),
    'cancelled',
  );
});

test('clearCompletedFileTransferEntries clears only successful rows in the selected scope', () => {
  const entries: FileTransferUiEntry[] = [
    { ...progress({ transferId: 'done-a', runId: 'a', state: 'done' }), updatedAt: 1 },
    { ...progress({ transferId: 'done-b', runId: 'b', state: 'done' }), updatedAt: 2 },
    { ...progress({ transferId: 'failed-a', runId: 'a', state: 'failed' }), updatedAt: 3 },
    { ...progress({ transferId: 'running-a', runId: 'a', state: 'running' }), updatedAt: 4 },
  ];

  assert.deepEqual(
    clearCompletedFileTransferEntries(entries, 'a').map((entry) => entry.transferId),
    ['done-b', 'failed-a', 'running-a'],
  );
});

test('inline run-detail view keeps all run-scoped transfers while global pill filters fleeting noise', () => {
  let entries = upsertFileTransfer(
    [],
    progress({
      transferId: 'tiny-run',
      runId: 'run-1',
      totalBytes: 2048,
      bytesTransferred: 1024,
      state: 'running',
    }),
    1_000,
  );
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'large-run',
      runId: 'run-1',
      totalBytes: GLOBAL_TRANSFER_MIN_BYTES,
      bytesTransferred: GLOBAL_TRANSFER_MIN_BYTES,
      state: 'done',
    }),
    1_050,
  );
  entries = upsertFileTransfer(
    entries,
    progress({
      transferId: 'other-run-fail',
      runId: 'run-2',
      totalBytes: 512,
      state: 'failed',
      error: 'enoent',
    }),
    1_050,
  );

  // Inline run-detail for run-1 sees both of run-1's transfers (even the tiny fresh one and done row after 3s).
  const inlineRun1 = filterVisibleTransferEntries(filterTransfersForRun(entries, 'run-1'));
  assert.deepEqual(
    inlineRun1.map((entry) => entry.transferId),
    ['tiny-run', 'large-run'],
  );

  // Global pill at t=1_050 hides the tiny fresh transfer, surfaces the large done transfer and failure.
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_050).map((entry) => entry.transferId),
    ['large-run', 'other-run-fail'],
  );

  // After 3s, the done transfer fades from global pill while failure remains (and tiny-run now exceeds 300ms).
  assert.deepEqual(
    filterGlobalFileTransfers(entries, 1_050 + GLOBAL_DONE_RETENTION_MS).map(
      (entry) => entry.transferId,
    ),
    ['tiny-run', 'other-run-fail'],
  );
});
