import assert from 'node:assert/strict';
import test from 'node:test';

import { buildStandaloneTimelineEntry } from '../src/client-cache/native-conversation-history.js';
import type { NativeSessionEvent } from '../src/index.js';
import { nativeFileRestoreAction } from '../src/index.js';

const changes = {
  from: 'a1',
  to: 'b2',
  files: [{ path: 'a.txt', status: 'modified' as const, additions: 2, deletions: 1 }],
};
const event = (over: Partial<NativeSessionEvent>): NativeSessionEvent => ({
  sequence: 7,
  type: 'files.restored',
  at: '2026-01-01T00:00:00.000Z',
  generation: 1,
  changes,
  ...over,
});
const chat = { workerManaged: false, state: 'idle' as const };
const catalog = { fileRestore: true as const };

test('a restore is offered on a turn and undone on its own entry', () => {
  const label = (over: Partial<NativeSessionEvent>) =>
    nativeFileRestoreAction(event(over), chat, catalog)?.label;
  assert.equal(label({ type: 'turn.changes' }), 'Restore files');
  assert.equal(label({ data: { sequence: 3 } }), 'Undo restore');
  assert.equal(label({ data: { sequence: 5, undo: true } }), 'Restore again');
});

test('no restore on an older gateway, a worker, or an entry without a checkpoint', () => {
  const turn = event({ type: 'turn.changes' });
  assert.equal(nativeFileRestoreAction(turn, chat, {}), undefined);
  assert.equal(nativeFileRestoreAction(turn, chat, undefined), undefined);
  assert.equal(nativeFileRestoreAction(turn, { ...chat, workerManaged: true }, catalog), undefined);
  assert.equal(nativeFileRestoreAction(turn, { ...chat, state: 'closed' }, catalog), undefined);
  // A failed session keeps its checkpoints, and so does one that resumes on its next input.
  assert.ok(nativeFileRestoreAction(turn, { ...chat, state: 'failed' }, catalog));
  const lost = { ...chat, state: 'closed' as const, resumesOnInput: true };
  assert.ok(nativeFileRestoreAction(turn, lost, catalog));
  assert.equal(nativeFileRestoreAction(turn, undefined, catalog), undefined);
  for (const without of [{ files: [], unavailable: 'too slow' }, { files: changes.files }])
    assert.equal(nativeFileRestoreAction({ ...turn, changes: without }, chat, catalog), undefined);
});

test('the conversation says what a restore did', () => {
  const text = (data: Record<string, unknown>) =>
    buildStandaloneTimelineEntry(event({ data }), () => '')?.text;
  assert.equal(text({ sequence: 3 }), 'Restored 1 file · +2 −1');
  assert.equal(text({ sequence: 5, undo: true }), 'Undid the restore of 1 file · +2 −1');
  assert.match(
    text({ sequence: 3, incomplete: true }) ?? '',
    /Some files may not have been put back$/,
  );
});
