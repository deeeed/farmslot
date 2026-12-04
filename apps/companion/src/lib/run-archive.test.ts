import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods } from '@farmslot/protocol';

import {
  archiveCompanionRun,
  canArchiveCompanionRun,
  RUN_ARCHIVE_TIMEOUT_MS,
  runArchiveConfirmationCopy,
} from './run-archive';

test('canArchiveCompanionRun offers Archive only for unarchived archivable runs when actionable', () => {
  const skipped = [{ name: 'monitor', status: 'skipped' as const }];
  const failed = { status: 'failed' as const, steps: skipped, decisions: [] };
  const done = { status: 'done' as const, steps: skipped, decisions: [] };
  const cancelled = { status: 'cancelled' as const, steps: skipped, decisions: [] };
  const settledBlocked = { status: 'blocked' as const, steps: skipped, decisions: [] };
  const pendingBlocked = {
    status: 'blocked' as const,
    steps: skipped,
    decisions: [{ resolvedAt: undefined }],
  };
  const running = { status: 'monitoring' as const, steps: skipped, decisions: [] };

  assert.equal(canArchiveCompanionRun(failed, true), true);
  assert.equal(canArchiveCompanionRun(done, true), true);
  assert.equal(canArchiveCompanionRun(cancelled, true), true);
  assert.equal(canArchiveCompanionRun(settledBlocked, true), true);

  assert.equal(canArchiveCompanionRun(failed, false), false);
  assert.equal(
    canArchiveCompanionRun({ ...failed, archivedAt: '2026-12-01T00:00:00Z' }, true),
    false,
  );
  assert.equal(canArchiveCompanionRun(pendingBlocked, true), false);
  assert.equal(canArchiveCompanionRun(running, true), false);
  assert.equal(canArchiveCompanionRun(null, true), false);
});

test('runArchiveConfirmationCopy mentions history and held slot release', () => {
  const withSlot = runArchiveConfirmationCopy({ ticketOrPr: 'PR #42', slotId: 'mm-2' });
  assert.equal(withSlot.title, 'Archive run?');
  assert.match(withSlot.message, /PR #42/);
  assert.match(withSlot.message, /history/);
  assert.match(withSlot.message, /mm-2/);

  const withoutSlot = runArchiveConfirmationCopy({ ticketOrPr: 'ISSUE-7', slotId: null });
  assert.match(withoutSlot.message, /ISSUE-7/);
  assert.match(withoutSlot.message, /release its slot if held/);
});

test('archiveCompanionRun calls Methods.RUN_ARCHIVE with slot operation timeout', async () => {
  const calls: Array<{ method: string; params: unknown; timeout: unknown }> = [];
  const client = {
    async request<T>(method: string, params?: Record<string, unknown>, timeout?: number | null) {
      calls.push({ method, params, timeout });
      return { ok: true, runId: 'run-42' } as T;
    },
  };
  const res = await archiveCompanionRun(client, 'run-42');
  assert.deepEqual(res, { ok: true, runId: 'run-42' });
  assert.deepEqual(calls, [
    { method: Methods.RUN_ARCHIVE, params: { runId: 'run-42' }, timeout: RUN_ARCHIVE_TIMEOUT_MS },
  ]);
});
