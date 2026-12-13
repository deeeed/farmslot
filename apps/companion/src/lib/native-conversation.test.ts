import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionReadResult,
} from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import {
  mergeIncomingConversationDraft,
  nativeAwayFromEnd,
  nativeConversationWritable,
  nativeFollowAction,
  nativeRetryAvailable,
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
  nativeTranscriptList,
  planIncomingDraftRequest,
  resolveRestoredConversationControls,
} from './native-conversation';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  text?: string,
): NativeSessionEvent {
  return {
    sessionId: 'session',
    generation: 'generation',
    sequence,
    type,
    commandId: 'command',
    at: '2026-09-12T00:00:00Z',
    text,
  };
}
function page(events: NativeSessionEvent[]): NativeSessionReadResult {
  return {
    session: {
      id: 'session',
      generation: 'generation',
      hostPid: 0,
      runner: 'fixture',
      nativeSessionId: 'conversation',
      ownerPrincipalId: 'owner',
      executionNodeId: 'local',
      accountContextId: 'owner',
      cwd: '/fixture',
      executable: '',
      version: 'fixture',
      mode: 'default',
      accountMode: 'native',
      state: 'idle',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events,
    cursor: events.at(-1)?.sequence ?? 0,
    hasMore: false,
    commands: [],
    pendingRequests: [],
  };
}

test("the message field stays open while a streaming worker's history only waits for its reread", () => {
  const now = Date.parse('2026-10-30T00:00:00Z');
  const snapshot = {
    ...page([event(1, 'text.delta', 'streaming')]),
    session: { ...page([]).session, state: 'running' as const },
  };
  const stamp = { epoch: 'epoch', dependencies: [] };
  const live = { status: 'stale' as const, data: snapshot, observedAt: now, resourceState: stamp };
  const input = {
    allowed: true,
    ready: true,
    connected: true,
    history: live,
    snapshot,
    workerControl: false,
    now,
  };
  assert.equal(nativeConversationWritable(input), true, 'a change notice keeps input open');
  const superseded = { code: 'RESOURCE_OBSERVATION_CHANGED', message: 'changed' };
  assert.equal(
    nativeConversationWritable({ ...input, history: { ...live, error: superseded } }),
    true,
  );
  assert.equal(
    nativeConversationWritable({
      ...input,
      history: { ...live, error: superseded },
      now: now + 60_000,
    }),
    false,
    'reads superseded for 60 s count as saved',
  );
  const failed = { code: 'NATIVE_SOURCE_UNAVAILABLE', message: 'unavailable' };
  assert.equal(
    nativeConversationWritable({ ...input, history: { ...live, error: failed } }),
    false,
  );
  assert.equal(nativeConversationWritable({ ...input, connected: false }), false);
  const { resourceState: _, ...restored } = live;
  assert.equal(
    nativeConversationWritable({ ...input, history: restored }),
    false,
    'storage waits for a live read',
  );
  const dropped = { ...input, history: restored, liveUntilDrop: true };
  assert.equal(nativeConversationWritable(dropped), true, 'typing goes on through a short drop');
  assert.equal(nativeConversationWritable({ ...dropped, connected: false }), false);
  assert.equal(
    nativeConversationWritable({ ...dropped, history: { ...restored, error: failed } }),
    false,
    'a failed reread ends it',
  );
  const worker = { ...snapshot, session: { ...snapshot.session, workerManaged: true } };
  const run = { status: 'stale' as const, data: {}, observedAt: now };
  const workerInput = {
    ...input,
    snapshot: worker,
    history: { ...live, data: worker },
    workerControl: true,
  };
  assert.equal(
    nativeConversationWritable({ ...workerInput, run }),
    true,
    'a run write does not lock a worker',
  );
  assert.equal(
    nativeConversationWritable({ ...workerInput, run: { ...run, error: failed } }),
    false,
  );
});

test('a queued message waits for its turn instead of offering a retry', () => {
  const receipt = (
    state: NativeCommandReceipt['state'],
    queued?: boolean,
  ): NativeCommandReceipt => ({
    generation: 'generation',
    commandId: 'command',
    state,
    submitted: !queued,
    accepted: false,
    ...(queued ? { queued } : {}),
  });
  assert.equal(nativeRetryAvailable(undefined), true);
  assert.equal(nativeRetryAvailable(receipt('pending')), true);
  assert.equal(nativeRetryAvailable(receipt('unknown')), true);
  assert.equal(nativeRetryAvailable(receipt('pending', true)), false);
  assert.equal(nativeRetryAvailable(receipt('accepted')), false);
  assert.equal(nativeRetryAvailable(receipt('completed')), false);
});

test("the conversation list drops a closed fold's tools and keeps its keys", () => {
  const tool = (sequence: number, type: NativeSessionEvent['type']): NativeSessionEvent => ({
    ...event(sequence, type),
    nativeId: 'tool-1',
    tool: {
      name: 'Bash',
      kind: 'command',
      command: 'ls',
      status: type === 'tool.completed' ? 'completed' : 'running',
    },
  });
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', 'hello'),
    tool(2, 'tool.started'),
    tool(3, 'tool.completed'),
    event(4, 'text.delta', 'done'),
    event(5, 'turn.completed'),
  ];
  const rows = nativeTimelineRows(nativeTimeline(events));
  const work = rows.find((row) => row.kind === 'work');
  assert.ok(work);
  const toolRow = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'tool');
  assert.ok(toolRow?.kind === 'entry' && toolRow.fold === work.key);
  const request: NativeSessionEvent = {
    ...event(6, 'question.requested'),
    request: { id: 'q1', title: 'Which one?' },
  };

  const closed = nativeTranscriptList(rows, () => false, 'command-2', [request]);
  assert.equal(closed.items.includes(toolRow), false);
  assert.equal(closed.openFolds.has(work.key), false);
  assert.deepEqual(closed.items.map(nativeTranscriptItemKey), [
    ...rows
      .filter((row) => row !== toolRow)
      .map((row) => (row.kind === 'work' ? `work:${row.key}` : String(row.key))),
    'command-2',
    'generation:q1',
  ]);

  const open = nativeTranscriptList(rows, (key) => key === work.key, undefined, []);
  assert.equal(open.openFolds.has(work.key), true);
  // Rows are the items themselves, so a kept row is the same cell item.
  assert.deepEqual(open.items, rows);
  assert.equal(open.items[1], rows[1]);
  assert.equal(nativeTranscriptItemType(toolRow), 'tool');
  assert.equal(nativeTranscriptItemType(work), 'work');
});

test('only a jump from beyond the follow slack counts as the screen scrolling itself', () => {
  // At or near the end a jump may move nothing and send no scroll event to end it.
  assert.equal(nativeAwayFromEnd(0), false);
  assert.equal(nativeAwayFromEnd(-0.5), false);
  assert.equal(nativeAwayFromEnd(79), false);
  assert.equal(nativeAwayFromEnd(80), true);
  assert.equal(nativeAwayFromEnd(5000), true);
});

test('new output follows only a reader at the end who is not scrolling', () => {
  const at = (following: boolean, userScrolling: boolean, disclosed = false) =>
    nativeFollowAction({ following, userScrolling, disclosed });
  assert.equal(at(true, false), 'pin');
  // A reader who just began scrolling up is not pulled back by the next streamed token.
  assert.equal(at(true, true), 'hold');
  assert.equal(at(false, false), 'hold');
  assert.equal(at(false, true), 'hold');
  // Opening a cell re-reads the reader's place instead of scrolling.
  assert.equal(at(true, false, true), 'recheck');
  assert.equal(at(false, true, true), 'recheck');
});

test('an Ask draft arriving before AsyncStorage restore completes never wipes saved pending or responses journals', () => {
  const incoming = { text: 'Inspect blocked run-42', seq: 1 };
  // Before restoration finishes, the write is deferred so empty refs never overwrite storage.
  assert.deepEqual(
    planIncomingDraftRequest({ request: incoming, lastAppliedSeq: undefined, restored: false }),
    { action: 'defer', request: incoming },
  );

  // Once AsyncStorage resolves with a pending delivery command and answered requests,
  // merging keeps pending and responses intact while applying the Ask draft text.
  const savedPending = { commandId: 'cmd-99', generation: 'gen-1', text: 'In-flight command' };
  const savedQueued = { commandId: 'cmd-98', generation: 'gen-1', text: 'Queued command' };
  const resolved = resolveRestoredConversationControls({
    saved: {
      draft: 'stale draft',
      pending: savedPending,
      queued: [savedQueued],
      responses: ['req-1', 'req-2'],
    },
    pendingRequest: incoming,
    lastAppliedSeq: undefined,
  });
  assert.deepEqual(resolved, {
    draft: 'Inspect blocked run-42',
    pending: savedPending,
    queued: [savedQueued],
    responses: ['req-1', 'req-2'],
    appliedSeq: 1,
    shouldPersist: true,
  });

  // Duplicate seq is ignored after restoration.
  assert.deepEqual(
    planIncomingDraftRequest({ request: incoming, lastAppliedSeq: 1, restored: true }),
    { action: 'ignore' },
  );

  // A subsequent Ask request after restoration applies immediately.
  const nextRequest = { text: 'Review decision dec-7', seq: 2 };
  assert.deepEqual(
    planIncomingDraftRequest({ request: nextRequest, lastAppliedSeq: 1, restored: true }),
    { action: 'apply', request: nextRequest },
  );
});

test('a queued one-shot Ask draft overrides an existing empty saved draft while preserving restored journals', () => {
  const savedPending = { commandId: 'cmd-5', generation: 'gen-2', text: 'Queued turn' };
  const resolved = resolveRestoredConversationControls({
    saved: {
      draft: '',
      pending: savedPending,
      responses: ['req-a'],
    },
    queuedDraft: 'Diagnose failed run-501',
  });
  assert.deepEqual(resolved, {
    draft: 'Diagnose failed run-501',
    pending: savedPending,
    queued: [],
    responses: ['req-a'],
    appliedSeq: undefined,
    shouldPersist: true,
  });

  // Without a pending request or queued handoff, restore keeps saved draft without rewriting.
  const normal = resolveRestoredConversationControls({
    saved: { draft: 'Existing unsent note', pending: savedPending, responses: ['req-a'] },
  });
  assert.deepEqual(normal, {
    draft: 'Existing unsent note',
    pending: savedPending,
    queued: [],
    responses: ['req-a'],
    appliedSeq: undefined,
    shouldPersist: false,
  });
});

test('preserveExisting Ask Co-Pilot handoffs keep non-empty unsent user text while overriding empty saved drafts', () => {
  // Empty saved draft after a prior send is replaced cleanly.
  const afterSend = resolveRestoredConversationControls({
    saved: { draft: '', responses: ['req-1'] },
    pendingRequest: { text: 'Diagnose decision dec-99', seq: 3, preserveExisting: true },
  });
  assert.equal(afterSend.draft, 'Diagnose decision dec-99');
  assert.equal(afterSend.shouldPersist, true);
  assert.deepEqual(afterSend.responses, ['req-1']);

  // Existing non-empty user text (including leading indentation) is preserved non-destructively.
  const merged = resolveRestoredConversationControls({
    saved: { draft: '  const x = 1;  ', responses: ['req-1'] },
    pendingRequest: { text: 'Diagnose decision dec-99', seq: 4, preserveExisting: true },
  });
  assert.equal(merged.draft, '  const x = 1;\n\nDiagnose decision dec-99');
  assert.equal(merged.shouldPersist, true);

  // Queued native fallback handoff with preserveExisting also merges non-destructively.
  const queuedMerged = resolveRestoredConversationControls({
    saved: { draft: '  indented note', responses: ['req-1'] },
    queuedDraft: { text: 'Diagnose machine mini', preserveExisting: true },
  });
  assert.equal(queuedMerged.draft, '  indented note\n\nDiagnose machine mini');
  assert.equal(queuedMerged.shouldPersist, true);

  // Duplicate incoming handoff returns existingDraft unmodified (preserving indentation).
  assert.equal(
    mergeIncomingConversationDraft(
      '  My note\n\nDiagnose decision dec-99  ',
      'Diagnose decision dec-99',
      true,
    ),
    '  My note\n\nDiagnose decision dec-99  ',
  );
});
