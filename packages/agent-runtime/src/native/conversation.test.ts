import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  deriveNativeSessionAnalytics,
  type NativeConversationUpdate,
  type NativeSessionEvent,
  type NativeSessionReadResult,
  parseInteractiveCards,
} from '@farmslot/protocol';
import {
  MAX_TOOL_OUTPUT_DELTA_BYTES,
  reduceNativeConversation,
} from '@farmslot/protocol/client-cache';
import { NATIVE_CONVERSATION_LIMITS } from '@farmslot/protocol/rpc';

import { updateConversation } from './manager/conversation-view.js';
import { NativeCommandReceipts } from './manager/types.js';
import {
  NativeConversationJournal,
  NativeConversationSubscription,
  splitNativeText,
} from './conversation.js';
import { compactEventDiagnostics } from './manager.js';
import { NativeWorkerHistory } from './worker-history.js';
import { discoverWorkspaceInstructions } from './workspace-files.js';

const session: NativeSessionReadResult['session'] = {
  id: 'session',
  generation: 'generation',
  hostPid: 1,
  runner: 'codex',
  nativeSessionId: 'conversation',
  ownerPrincipalId: 'owner',
  executionNodeId: 'mini',
  accountContextId: 'ambient',
  cwd: '/work',
  executable: '/bin/codex',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};
const event = (sequence: number, text = 'x'): NativeSessionEvent => ({
  sessionId: session.id,
  generation: session.generation,
  sequence,
  at: '2026-11-06T00:00:00Z',
  type: 'text.delta',
  commandId: 'command',
  text,
});
const page = (events: NativeSessionEvent[]): NativeSessionReadResult => ({
  session,
  events,
  commands: [],
  pendingRequests: [],
  cursor: events.at(-1)?.sequence ?? 0,
  hasMore: false,
});

/** A budget that sends everything a journal keeps, to compare it with a client's own projection. */
const WHOLE_PROJECTION = { initialRows: Infinity, initialBytes: Infinity };

test('a listener armed at high water sees each later committed event once', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1, 'before')]));
  const seen: number[] = [];
  const stop = journal.listen(() => seen.push(journal.sequence));
  const initial = journal.resume();
  assert.equal(initial.kind, 'reset');
  journal.commit(page([event(2, 'after')]));
  assert.deepEqual(seen, [2]);
  assert.equal(journal.sequence, 2);
  stop();
  journal.commit(page([event(3)]));
  assert.deepEqual(seen, [2]);
});

test('bounded replay resets an obsolete/ahead/foreign cursor and retains the active prefix', () => {
  const journal = new NativeConversationJournal('host');
  for (let i = 1; i <= 140; i++) journal.commit(page([event(i)]));
  const current = {
    hostGeneration: 'host',
    executionNodeId: 'mini',
    sessionId: 'session',
    generation: 'generation',
    sequence: 139,
  };
  const replay = journal.resume(current);
  assert.equal(replay.kind, 'replay');
  if (replay.kind === 'replay')
    assert.deepEqual(
      replay.page.events.map((e) => e.sequence),
      [140],
    );
  // Every event this journal still holds can be replayed, however many the client missed.
  const all = journal.resume({ ...current, sequence: 0 });
  assert.equal(all.kind, 'replay');
  if (all.kind === 'replay') assert.equal(all.page.events.length, 140);
  for (const after of [
    { ...current, sequence: 141 },
    { ...current, hostGeneration: 'old-host' },
    { ...current, generation: 'old' },
    { ...current, executionNodeId: 'other' },
  ]) {
    const reset = journal.resume(after);
    assert.equal(reset.kind, 'reset');
    if (reset.kind === 'reset') {
      assert.equal(
        reset.snapshot.events
          .filter((e) => e.type === 'text.delta')
          .map((e) => e.text)
          .join(''),
        'x'.repeat(140),
      );
      assert.equal(reset.cursor.sequence, 140);
    }
  }
});

test('a long drop replays only the missed events until the bytes no longer fit', () => {
  const journal = new NativeConversationJournal('host');
  for (let i = 1; i <= 3000; i++) journal.commit(page([event(i)]));
  const cursor = {
    hostGeneration: 'host',
    executionNodeId: 'mini',
    sessionId: 'session',
    generation: 'generation',
  };
  const replay = journal.resume({ ...cursor, sequence: 2700 });
  assert.equal(replay.kind, 'replay');
  if (replay.kind === 'replay')
    assert.deepEqual(
      replay.page.events.map((e) => e.sequence),
      Array.from({ length: 300 }, (_, i) => 2701 + i),
    );

  // The byte budget, not the event count, ends what a journal of large events can replay.
  for (let i = 3001; i <= 3030; i++) journal.commit(page([event(i, 'y'.repeat(50_000))]));
  assert.equal(journal.resume({ ...cursor, sequence: 3000 }).kind, 'reset');
  const recent = journal.resume({ ...cursor, sequence: 3025 });
  assert.equal(recent.kind, 'replay');
  assert.ok(Buffer.byteLength(JSON.stringify(recent)) <= 1024 * 1024 - 1024);
});

test('a first open sends a small tail whose boundary meets the older history exactly', () => {
  const { initialRows, initialBytes } = NATIVE_CONVERSATION_LIMITS;
  const tool = (seq: number, nativeId = `call_${seq}`, output = 'ok'): NativeSessionEvent => ({
    ...event(seq),
    type: 'tool.completed',
    text: undefined,
    nativeId,
    tool: { name: 'ls', kind: 'command', status: 'completed', output },
  });
  const open = (journal: NativeConversationJournal) => {
    const reset = journal.resume();
    assert(reset.kind === 'reset');
    return reset.snapshot;
  };

  const rows = new NativeConversationJournal('host');
  rows.commit(page([{ ...event(1), type: 'command.submitted', text: 'Start here' }]));
  for (let i = 2; i <= 200; i++) rows.commit(page([tool(i)]));
  const tail = open(rows);
  assert.equal(tail.events.length, initialRows);
  assert.equal(tail.historyBefore, tail.events[0]!.sequence - 1);
  assert.equal(tail.truncated, true);
  assert.equal(tail.openingPrompt?.text, 'Start here');
  assert.equal(rows.resume(undefined, WHOLE_PROJECTION).kind, 'reset');

  const large = new NativeConversationJournal('host');
  for (let i = 1; i <= 20; i++) large.commit(page([tool(i, undefined, 'z'.repeat(20_000))]));
  assert.ok(Buffer.byteLength(JSON.stringify(open(large).events)) <= initialBytes + 1024);
  large.commit(page([tool(21, undefined, 'z'.repeat(200_000))]));
  assert.deepEqual(
    open(large).events.map((e) => e.sequence),
    [21],
    'the newest row always goes, whatever its size',
  );

  // An answer still streaming around subagent rows is absorbed by its first row, far above the tail.
  const subagent = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const active = new NativeConversationJournal('host');
  for (let i = 1; i <= 50; i++) active.commit(page([tool(i)]));
  active.commit(page([event(51, 'answer ')]));
  for (let i = 52; i <= 251; i++) active.commit(page([tool(i, `${subagent}:call_${i}`)]));
  active.commit(page([event(252, 'continues')]));
  const streaming = open(active);
  assert.equal(streaming.events[0]!.sequence, 51);
  assert.equal(streaming.events[0]!.text, 'answer continues');
  assert.equal(streaming.historyBefore, 50);

  // The same rows before the answer goes on: its next delta still belongs to the first one.
  const quiet = new NativeConversationJournal('host');
  for (let i = 1; i <= 50; i++) quiet.commit(page([tool(i)]));
  quiet.commit(page([event(51, 'answer ')]));
  for (let i = 52; i <= 251; i++) quiet.commit(page([tool(i, `${subagent}:call_${i}`)]));
  assert.equal(open(quiet).events[0]!.sequence, 51);

  // A tool still running far above the tail: its first output needs the row it started.
  const running = new NativeConversationJournal('host');
  const started = (i: number, id: string) =>
    ({ ...event(i), type: 'tool.started', text: undefined, nativeId: id }) as const;
  running.commit(page([started(1, 'abandoned'), { ...event(2), type: 'turn.started' }]));
  for (let i = 3; i <= 40; i++) running.commit(page([tool(i)]));
  running.commit(page([started(41, 'slow')]));
  for (let i = 42; i <= 241; i++) running.commit(page([tool(i)]));
  assert.equal(open(running).events[0]!.sequence, 41);
  running.commit(page([{ ...started(242, 'slow'), type: 'tool.completed' }]));
  assert.equal(open(running).events[0]!.sequence, 242 - initialRows + 1, 'a finished tool can go');
});

test('text splitting preserves utf8 bytes and bounds encoded events, including escaped characters', () => {
  const text = '😀\n"\\'.repeat(100_000);
  const parts = splitNativeText(text);
  assert.equal(parts.join(''), text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => Buffer.byteLength(JSON.stringify(event(1, part))) < 64 * 1024));
});

test('reset and metadata are bounded, oversized active prefix has a journal continuation', () => {
  const journal = new NativeConversationJournal('host');
  for (let i = 1; i <= 40; i++) journal.commit(page([event(i, 'x'.repeat(60_000))]));
  const reset = journal.resume();
  assert.ok(Buffer.byteLength(JSON.stringify(reset)) <= 1024 * 1024);
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.truncated, true);
    assert.ok(reset.snapshot.activePrefixAfter !== undefined);
  }
});

test('live delivery waits for the initial result and batches new events within one frame', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1, 'initial')]));
  const delivered: NativeConversationUpdate[] = [];
  const subscription = new NativeConversationSubscription(journal, undefined, (update) =>
    delivered.push(update),
  );
  journal.commit(page([event(2, 'new')]));
  t.mock.timers.tick(100);
  assert.equal(delivered.length, 0, 'initial result must precede queued live delivery');
  subscription.start();
  t.mock.timers.tick(15);
  assert.equal(delivered.length, 0);
  t.mock.timers.tick(1);
  assert.equal(delivered.length, 1);
  const update = delivered[0];
  assert.equal(update.kind, 'delta');
  if (update.kind === 'delta') {
    assert.deepEqual(
      update.page.events.map((e) => e.sequence),
      [2],
    );
    assert.equal(update.page.events.map((e) => e.text).join(''), 'new');
  }
  subscription.stop();
  journal.commit(page([event(3, 'unobserved')]));
  t.mock.timers.tick(1000);
  assert.equal(delivered.length, 1);
});

test('sixty-four kilobytes flush immediately without cumulative assistant text', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1, 'initial')]));
  const delivered: NativeConversationUpdate[] = [];
  const subscription = new NativeConversationSubscription(journal, undefined, (update) =>
    delivered.push(update),
  );
  subscription.start();
  journal.commit(page([event(2, 'a'.repeat(60_000))]));
  journal.commit(page([event(3, 'b'.repeat(10_000))]));
  assert.equal(delivered.length, 1);
  const update = delivered[0];
  assert.equal(update.kind, 'delta');
  if (update.kind === 'delta')
    assert.deepEqual(
      update.page.events.map((e) => e.sequence),
      [2, 3],
    );
  subscription.stop();
});

test('a paused subscriber overflows explicitly after one MiB and never silently drops events', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1)]));
  const delivered: NativeConversationUpdate[] = [];
  const subscription = new NativeConversationSubscription(journal, undefined, (update) =>
    delivered.push(update),
  );
  for (let i = 2; i <= 30; i++) journal.commit(page([event(i, 'x'.repeat(60_000))]));
  assert.deepEqual(delivered, []);
  subscription.start();
  assert.deepEqual(delivered, [{ kind: 'terminal', reason: 'resync-required' }]);
  t.mock.timers.tick(1000);
  assert.equal(delivered.length, 1);
});

test('an info-only committed setting is delivered even though the event cursor is unchanged', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1)]));
  const delivered: NativeConversationUpdate[] = [];
  const subscription = new NativeConversationSubscription(journal, undefined, (update) =>
    delivered.push(update),
  );
  subscription.start();
  journal.commit({
    ...page([]),
    cursor: 1,
    session: { ...session, approvalMode: 'ask', approvalModePending: 'bypass' },
  });
  t.mock.timers.tick(50);
  const update = delivered[0];
  assert.equal(update.kind, 'delta');
  if (update.kind === 'delta') {
    assert.equal(update.cursor.sequence, 1);
    assert.deepEqual(update.page.events, []);
    assert(update.page.session);
    assert.equal(update.page.session.approvalModePending, 'bypass');
  }
  subscription.stop();
});

test('an oversized active segment keeps its beginning with a continuation into the original journal', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(page([event(1, 'ORIGINAL_PREFIX:' + 'a'.repeat(60_000))]));
  for (let i = 2; i <= 40; i++) journal.commit(page([event(i, 'b'.repeat(60_000))]));
  const reset = journal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    const text = reset.snapshot.events
      .filter((e) => e.type === 'text.delta')
      .map((e) => e.text)
      .join('');
    assert.ok(
      text.startsWith('ORIGINAL_PREFIX:'),
      'reconnect must retain the active prefix, not replace it with its tail',
    );
    assert.ok(
      reset.snapshot.activePrefixAfter !== undefined &&
        reset.snapshot.activePrefixAfter < reset.cursor.sequence,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(reset)) <= 1024 * 1024);
  }
});

test('a completed oversized segment keeps its explicit omission window', () => {
  const journal = new NativeConversationJournal('host');
  for (let i = 1; i <= 40; i++) journal.commit(page([event(i, 'x'.repeat(60_000))]));
  journal.commit(
    page([{ ...event(41), type: 'turn.completed', text: undefined, status: 'completed' }]),
  );
  const reset = journal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.activePrefixAfter, undefined);
    const [gap] = reset.snapshot.omissions ?? [];
    assert(gap && gap.anchorSequence === 1 && gap.after > 0 && gap.through === 40);
  }
});

test('a recovered generation marks unprojected prior lease events as historical', () => {
  const journal = new NativeConversationJournal('new-host');
  journal.commit({
    ...page([event(241)]),
    scope: { leaseId: 'lease', startAfter: 0, endAt: 241, released: false },
  });
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.historyBefore, 240);
    assert.equal(reset.snapshot.truncated, true);
  }
});

test('oversized request metadata has explicit original-read continuation instead of a reset loop', () => {
  const journal = new NativeConversationJournal('host');
  const pending = {
    ...event(1),
    type: 'approval.requested' as const,
    request: {
      id: 'request',
      kind: 'approval' as const,
      title: 'Approve',
      detail: 'x'.repeat(1_100_000),
    },
  };
  journal.commit({ ...page([event(1)]), pendingRequests: [pending] });
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.ok(Buffer.byteLength(JSON.stringify(reset)) < 1024 * 1024);
    assert.deepEqual(reset.snapshot.metadataOmitted, { commands: 0, pendingRequests: 1 });
    assert.deepEqual(reset.snapshot.pendingRequests, []);
  }
});

test('text batches carry only appended events and cursor when metadata is unchanged', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const journal = new NativeConversationJournal('host');
  journal.commit(page([]));
  const delivered: NativeConversationUpdate[] = [];
  const subscription = new NativeConversationSubscription(journal, undefined, (update) =>
    delivered.push(update),
  );
  subscription.start();
  journal.commit({ ...journal.metadata!, events: [event(1, 'new text')], cursor: 1 });
  t.mock.timers.tick(50);
  assert.equal(delivered.length, 1);
  const update = delivered[0];
  assert.equal(update.kind, 'delta');
  if (update.kind === 'delta')
    assert.deepEqual(Object.keys(update.page).sort(), ['cursor', 'events']);
  subscription.stop();
});

test('text chunks include their JSON quotes in the journal append bound', () => {
  for (const value of ['x'.repeat(60 * 1024), '\"'.repeat(60 * 1024), '🙂'.repeat(60 * 1024)]) {
    const chunks = splitNativeText(value);
    assert.equal(chunks.join(''), value);
    assert(chunks.every((chunk) => Buffer.byteLength(JSON.stringify(chunk)) <= 60 * 1024));
  }
});

test('journal coalesces thinking.delta, bounds tool.output.delta in projection, and forwards turn.usage', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(page([{ ...event(1, 'Step 1: '), type: 'thinking.delta' }]));
  journal.commit(page([{ ...event(2, 'analyze'), type: 'thinking.delta', durationMs: 900 }]));
  journal.commit(
    page([
      {
        ...event(3),
        type: 'tool.started',
        text: undefined,
        nativeId: 'bash-1',
        tool: { name: 'bash', kind: 'command', command: 'yarn test', status: 'in_progress' },
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(4),
        type: 'tool.output.delta',
        text: undefined,
        nativeId: 'bash-1',
        chunk: 'head-' + 'a'.repeat(MAX_TOOL_OUTPUT_DELTA_BYTES),
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(5),
        type: 'tool.output.delta',
        text: undefined,
        nativeId: 'bash-1',
        chunk: 'tail-ok\n',
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(6),
        type: 'turn.usage',
        text: undefined,
        usage: {
          inputTokens: 2048,
          outputTokens: 512,
          tokensPerSecond: 42.5,
          elapsedMs: 12047,
          local: true,
        },
      },
    ]),
  );

  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.events.length, 3);
    assert.equal(reset.snapshot.events[0].type, 'thinking.delta');
    assert.equal(reset.snapshot.events[0].text, 'Step 1: analyze');
    assert.equal(reset.snapshot.events[0].durationMs, 900);
    assert.equal(reset.snapshot.events[1].type, 'tool.started');
    const output = reset.snapshot.events[1].tool?.output as string;
    assert.ok(output.endsWith('tail-ok\n'));
    assert.ok(!output.includes('head-'));
    assert.ok(Buffer.byteLength(output) <= MAX_TOOL_OUTPUT_DELTA_BYTES);
    assert.equal(reset.snapshot.events[2].type, 'turn.usage');
    assert.equal(reset.snapshot.events[2].usage?.tokensPerSecond, 42.5);
    assert.equal(reset.snapshot.events[2].usage?.local, true);
  }
});

test('journal preserves structured initial tool output when tool.output.delta chunks arrive', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(
    page([
      {
        ...event(1),
        type: 'tool.started',
        text: undefined,
        nativeId: 'acp-1',
        tool: {
          name: 'Run tests',
          kind: 'command',
          command: 'yarn test',
          status: 'in_progress',
          output: { stdout: 'starting\n', stderr: '' },
        },
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(2),
        type: 'tool.output.delta',
        text: undefined,
        nativeId: 'acp-1',
        chunk: 'done\n',
        stream: 'stdout',
      },
    ]),
  );
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.events[0].tool?.output, 'starting\ndone\n');
  }
});

test('compactEventDiagnostics bounds oversized inline tool.diffs under the frame budget with an explicit notice', () => {
  const hugeDiffText = 'x'.repeat(1_200_000);
  const compacted = compactEventDiagnostics({
    type: 'tool.completed',
    commandId: 'c1',
    nativeId: 'w1',
    tool: {
      name: 'write',
      kind: 'file-edit',
      paths: ['big.txt'],
      input: { path: 'big.txt', content: hugeDiffText },
      diffs: [{ path: 'big.txt', oldText: null, newText: hugeDiffText }],
      status: 'completed',
    },
  });
  assert.equal(compacted.tool?.diffs, undefined);
  assert.match(String(compacted.data?.diffsOmitted), /native tool diffs omitted: .* bytes/);
  assert.match(String(compacted.tool?.output), /native tool diffs omitted: .* bytes/);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted)) < 64 * 1024);

  // Bounded event commits into the journal and resets cleanly under the 1 MiB frame cap.
  const journal = new NativeConversationJournal('host');
  journal.commit(
    page([
      {
        ...event(1),
        ...compacted,
        text: undefined,
      },
    ]),
  );
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  assert.ok(Buffer.byteLength(JSON.stringify(reset)) < 1024 * 1024);
});

test('NativeConversationJournal pins openingPrompt across >400-event eviction and omits it on short sessions', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(
    page([
      {
        ...event(1),
        type: 'session.started',
        text: undefined,
        commandId: undefined,
      },
      {
        ...event(2),
        type: 'command.submitted',
        commandId: 'cmd-turn-1',
        text: 'Investigate the entire build pipeline and report back',
      },
      {
        ...event(3),
        type: 'text.delta',
        commandId: 'cmd-turn-1',
        text: 'Starting investigation...',
      },
    ]),
  );

  // Short session: seq 2 is still in the projection, so reset omits openingPrompt (zero wire overhead).
  const shortReset = journal.resume();
  assert.equal(shortReset.kind, 'reset');
  if (shortReset.kind === 'reset') {
    assert.equal(shortReset.snapshot.historyBefore, 0);
    assert.equal(shortReset.snapshot.openingPrompt, undefined);
  }

  // Emit >400 distinct tool events so projection.shift() evicts seq 1 and seq 2.
  for (let seq = 4; seq <= 430; seq++) {
    journal.commit(
      page([
        {
          ...event(seq),
          type: 'tool.started',
          commandId: 'cmd-turn-1',
          nativeId: `tool-${seq}`,
          text: undefined,
          tool: { name: 'Read', title: `Read file ${seq}` },
        },
      ]),
    );
  }

  const evictedReset = journal.resume();
  assert.equal(evictedReset.kind, 'reset');
  if (evictedReset.kind === 'reset') {
    assert.ok(evictedReset.snapshot.historyBefore >= 2, 'seq 2 must be evicted');
    assert.equal(
      evictedReset.snapshot.events.some((item) => item.sequence === 2),
      false,
    );
    assert.deepEqual(evictedReset.snapshot.openingPrompt, {
      commandId: 'cmd-turn-1',
      sequence: 2,
      text: 'Investigate the entire build pipeline and report back',
      at: '2026-11-06T00:00:00Z',
    });

    // Mirror journal initialized via reset(snapshot) preserves openingPrompt too.
    const mirror = new NativeConversationJournal('mirror-host');
    mirror.reset(evictedReset.snapshot);
    const mirrorReset = mirror.resume();
    assert.equal(mirrorReset.kind, 'reset');
    if (mirrorReset.kind === 'reset') {
      assert.deepEqual(mirrorReset.snapshot.openingPrompt, evictedReset.snapshot.openingPrompt);
    }
  }
});

test('NativeConversationJournal bounds oversized openingPrompt to 16 KiB with truncated flag', () => {
  const journal = new NativeConversationJournal('host');
  journal.commit(
    page([
      {
        ...event(1),
        type: 'command.submitted',
        commandId: 'cmd-huge',
        text: 'A'.repeat(24 * 1024),
      },
    ]),
  );
  for (let seq = 2; seq <= 410; seq++) {
    journal.commit(
      page([
        {
          ...event(seq),
          type: 'tool.started',
          commandId: 'cmd-huge',
          nativeId: `tool-${seq}`,
          text: undefined,
          tool: { name: 'Bash', title: `cmd ${seq}` },
        },
      ]),
    );
  }
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.openingPrompt?.truncated, true);
    assert.equal(Buffer.byteLength(reset.snapshot.openingPrompt?.text ?? ''), 16 * 1024);
  }
});

test('discoverWorkspaceInstructions detects standard root instruction files without recursing', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-instructions-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), '# Agents\n');
    symlinkSync(join(root, 'AGENTS.md'), join(root, 'CLAUDE.md'));
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'nested', 'SOUL.md'), '# Nested ignored\n');
    mkdirSync(join(root, 'GEMINI.md')); // directory, not a file: must be ignored
    symlinkSync(join(root, 'missing.md'), join(root, '.cursorrules')); // dangling symlink: ignored

    symlinkSync(import.meta.filename, join(root, 'SOUL.md')); // leaves the workspace: no target

    assert.deepEqual(discoverWorkspaceInstructions(root), {
      sources: ['AGENTS.md', 'CLAUDE.md', 'SOUL.md'],
      sourceTargets: { 'CLAUDE.md': 'AGENTS.md' },
    });
    assert.deepEqual(discoverWorkspaceInstructions(join(root, 'does-not-exist')).sources, []);

    rmSync(join(root, 'SOUL.md'));
    writeFileSync(join(root, '..rules.md'), '# Dotted\n');
    symlinkSync('..rules.md', join(root, 'SOUL.md')); // a file name, not a parent folder
    assert.equal(discoverWorkspaceInstructions(root).sourceTargets?.['SOUL.md'], '..rules.md');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('updateConversation seeds openingPrompt from pre-populated record.events when journal is created mid-session', () => {
  const prePopulatedEvents: NativeSessionEvent[] = [
    { ...event(1), type: 'session.started', text: undefined, commandId: undefined },
    {
      ...event(2),
      type: 'command.submitted',
      commandId: 'cmd-before-restart',
      text: 'Original prompt before host restart',
    },
  ];
  for (let seq = 3; seq <= 425; seq++) {
    prePopulatedEvents.push({
      ...event(seq),
      type: 'tool.started',
      commandId: 'cmd-before-restart',
      nativeId: `tool-${seq}`,
      text: undefined,
      tool: { name: 'Read', title: `Read ${seq}` },
    });
  }
  const latestEvent: NativeSessionEvent = {
    ...event(426),
    type: 'text.delta',
    commandId: 'cmd-before-restart',
    text: 'Resumed output after restart',
  };
  prePopulatedEvents.push(latestEvent);

  const conversations = new Map<string, NativeConversationJournal>();
  updateConversation(
    { conversationGeneration: 'host-after-restart' },
    {
      info: session,
      events: prePopulatedEvents,
      commands: new NativeCommandReceipts(),
      pendingRequests: new Map(),
      workerHistory: new NativeWorkerHistory(),
      conversations,
    },
    latestEvent,
    true,
  );

  const journal = conversations.get('');
  assert.ok(journal);
  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.snapshot.historyBefore, 425);
    assert.deepEqual(reset.snapshot.openingPrompt, {
      commandId: 'cmd-before-restart',
      sequence: 2,
      text: 'Original prompt before host restart',
      at: '2026-11-06T00:00:00Z',
    });
  }

  // Metadata-only first commit after restart also records historyBefore and pins openingPrompt.
  const metaOnlyConversations = new Map<string, NativeConversationJournal>();
  updateConversation(
    { conversationGeneration: 'host-meta-only' },
    {
      info: { ...session, state: 'idle' },
      events: prePopulatedEvents,
      commands: new NativeCommandReceipts(),
      pendingRequests: new Map(),
      workerHistory: new NativeWorkerHistory(),
      conversations: metaOnlyConversations,
    },
    undefined,
    true,
  );
  const metaReset = metaOnlyConversations.get('')?.resume();
  assert.equal(metaReset?.kind, 'reset');
  if (metaReset?.kind === 'reset') {
    assert.equal(metaReset.snapshot.historyBefore, 426);
    assert.equal(metaReset.snapshot.openingPrompt?.commandId, 'cmd-before-restart');
  }
});

test('NativeConversationJournal preserves cumulative tokens, cost, and subagents across >400-event eviction', () => {
  const journal = new NativeConversationJournal('host');
  const earlyEvents: NativeSessionEvent[] = [
    { ...event(1), type: 'session.started', text: undefined, commandId: undefined },
    {
      ...event(2),
      type: 'turn.usage',
      commandId: 'c1',
      text: undefined,
      usage: {
        inputTokens: 15_000,
        outputTokens: 2_000,
        cacheReadTokens: 85_000,
        costUsd: 0.25,
      },
    },
    {
      ...event(3),
      type: 'tool.started',
      commandId: 'c1',
      nativeId: 'sa-early',
      text: undefined,
      tool: { name: 'Agent', title: 'Early codebase scan' },
    },
    {
      ...event(4),
      type: 'tool.completed',
      commandId: 'c1',
      nativeId: 'sa-early',
      text: undefined,
      at: '2026-11-06T00:00:04Z',
      tool: { name: 'Agent', status: 'completed' },
    },
  ];
  journal.commit(page(earlyEvents));

  // Push >400 subsequent events so early usage and subagent rows are evicted from projection.
  for (let seq = 5; seq <= 425; seq++) {
    journal.commit(
      page([
        {
          ...event(seq),
          type: 'tool.started',
          commandId: 'c2',
          nativeId: `read-${seq}`,
          text: undefined,
          tool: { name: 'Read', title: `Read ${seq}` },
        },
      ]),
    );
  }
  journal.commit(
    page([
      {
        ...event(426),
        type: 'turn.usage',
        commandId: 'c2',
        text: undefined,
        usage: { inputTokens: 5_000, outputTokens: 1_000, cacheReadTokens: 20_000, costUsd: 0.1 },
      },
    ]),
  );

  const evictedReset = journal.resume();
  assert.equal(evictedReset.kind, 'reset');
  if (evictedReset.kind === 'reset') {
    assert.ok(evictedReset.snapshot.historyBefore >= 4, 'early usage & subagent events evicted');
    assert.equal(evictedReset.snapshot.analytics?.turnsWithUsage, 2);
    assert.equal(evictedReset.snapshot.analytics?.totalTokens, 128_000);
    assert.ok(Math.abs((evictedReset.snapshot.analytics?.reportedCostUsd ?? 0) - 0.35) < 1e-9);
    assert.equal(evictedReset.snapshot.analytics?.subagentCount, 1);
    assert.equal(evictedReset.snapshot.analytics?.subagents?.[0]?.label, 'Early codebase scan');
    assert.equal(evictedReset.snapshot.analytics?.subagents?.[0]?.status, 'completed');

    // Mirror journal initialized via reset(snapshot) preserves cumulative analytics.
    const mirror = new NativeConversationJournal('mirror-host');
    mirror.reset(evictedReset.snapshot);
    const mirrorReset = mirror.resume();
    assert.equal(mirrorReset.kind, 'reset');
    if (mirrorReset.kind === 'reset') {
      assert.deepEqual(mirrorReset.snapshot.analytics, evictedReset.snapshot.analytics);
    }
  }
});

test('journal coalesces text.delta across interleaved subagent tool events and preserves activePrefixAfter & reset round-trip', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const journal = new NativeConversationJournal('host');
  journal.commit(
    page([
      event(
        1,
        '```farmslot-card\n{"version":1,"kind":"visual","title":"Golden Bank","html":"<div>part1',
      ),
    ]),
  );
  journal.commit(
    page([
      {
        ...event(2),
        type: 'tool.started',
        text: undefined,
        nativeId: `${subagentUuid}:call_1`,
        tool: { name: 'run_command', kind: 'command', status: 'pending' },
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(3),
        type: 'approval.resolved',
        text: undefined,
        nativeId: 'string:195',
        request: { id: 'req-1', title: 'run_command' },
        data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(4),
        type: 'tool.completed',
        text: undefined,
        nativeId: `${subagentUuid}:call_1`,
        tool: { name: 'run_command', kind: 'command', status: 'completed', output: 'ok' },
      },
    ]),
  );
  journal.commit(page([event(5, ' part2</div>"}\n```')]));
  // Real parent tool call must separate subsequent text.
  journal.commit(
    page([
      {
        ...event(6),
        type: 'tool.started',
        text: undefined,
        nativeId: 'call_parent',
        tool: { name: 'read_file', kind: 'file-read', status: 'in_progress' },
      },
    ]),
  );
  journal.commit(
    page([
      {
        ...event(7),
        type: 'tool.completed',
        text: undefined,
        nativeId: 'call_parent',
        tool: { name: 'read_file', kind: 'file-read', status: 'completed' },
      },
    ]),
  );
  journal.commit(page([event(8, 'After parent tool')]));

  const reset = journal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    const texts = reset.snapshot.events.filter((e) => e.type === 'text.delta');
    assert.equal(texts.length, 2);
    assert.equal(texts[1]!.text, 'After parent tool');
    const card = parseInteractiveCards(texts[0]!.text ?? '').find((s) => s.type === 'card');
    assert.ok(card && card.type === 'card' && card.card.kind === 'visual');
    assert.equal(card.card.html, '<div>part1 part2</div>');
    assert.deepEqual(
      reset.snapshot.events.map((e) => e.sequence),
      [1, 2, 3, 4, 6, 7, 8],
    );
    // Re-seeding a mirror journal preserves historyBefore/sequence bounds cleanly.
    const mirror = new NativeConversationJournal('host');
    mirror.reset(reset.snapshot);
    const mirrorReset = mirror.resume(undefined, WHOLE_PROJECTION);
    assert.equal(mirrorReset.kind, 'reset');
    if (mirrorReset.kind === 'reset') {
      assert.deepEqual(mirrorReset.snapshot.events, reset.snapshot.events);
    }
  }

  // Oversized active text followed by an interleaved subagent tool retains activePrefixAfter.
  const huge = new NativeConversationJournal('host');
  for (let i = 1; i <= 25; i++) {
    huge.commit(page([event(i, 'a'.repeat(60_000))]));
  }
  huge.commit(
    page([
      {
        ...event(26),
        type: 'tool.started',
        text: undefined,
        nativeId: `${subagentUuid}:call_99`,
        tool: { name: 'ls', kind: 'command', status: 'pending' },
      },
    ]),
  );
  const hugeReset = huge.resume(undefined, WHOLE_PROJECTION);
  assert.equal(hugeReset.kind, 'reset');
  if (hugeReset.kind === 'reset') {
    assert.ok(
      hugeReset.snapshot.activePrefixAfter !== undefined &&
        hugeReset.snapshot.activePrefixAfter < hugeReset.cursor.sequence,
    );
  }
});

test('journal and reduceNativeConversation match on 400-row and byte-cap eviction of coalesced non-tail anchors', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const cursorBase = {
    executionNodeId: session.executionNodeId,
    hostGeneration: 'host',
    sessionId: session.id,
    generation: session.generation,
  };

  // 1. 400-row cap eviction when projection[0] absorbed seq 5 across interleaved subagent rows seq 2..4.
  const rowJournal = new NativeConversationJournal('host');
  let clientSnap = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursorBase, sequence: 0 },
    snapshot: { ...page([]), historyBefore: 0, truncated: false },
  });
  const feedBoth = (ev: NativeSessionEvent) => {
    rowJournal.commit(page([ev]));
    clientSnap = reduceNativeConversation(clientSnap, {
      kind: 'delta',
      cursor: { ...cursorBase, sequence: ev.sequence },
      page: { cursor: ev.sequence, events: [ev] },
    });
  };

  feedBoth(event(1, 'part1 '));
  feedBoth({
    ...event(2),
    type: 'tool.started',
    text: undefined,
    nativeId: `${subagentUuid}:call_1`,
    tool: { name: 'ls', kind: 'command', status: 'pending' },
  });
  feedBoth({
    ...event(3),
    type: 'approval.resolved',
    text: undefined,
    nativeId: 'string:1',
    request: { id: 'req-1', title: 'ls' },
    data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
  });
  feedBoth({
    ...event(4),
    type: 'tool.completed',
    text: undefined,
    nativeId: `${subagentUuid}:call_1`,
    tool: { name: 'ls', kind: 'command', status: 'completed', output: 'ok' },
  });
  feedBoth(event(5, 'part2'));
  // Push 397 distinct parent tool rows (seq 6..402) so row count reaches 401 and evicts seq 1 + absorbed range 2..5.
  for (let seq = 6; seq <= NATIVE_CONVERSATION_LIMITS.projectionRows + 2; seq += 1) {
    feedBoth({
      ...event(seq),
      type: 'tool.started',
      text: undefined,
      nativeId: `call_parent_${seq}`,
      tool: { name: `tool-${seq}`, kind: 'command', status: 'completed' },
    });
  }

  const hostRowReset = rowJournal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(hostRowReset.kind, 'reset');
  if (hostRowReset.kind === 'reset') {
    assert.equal(hostRowReset.snapshot.events[0]!.sequence, 6);
    assert.equal(hostRowReset.snapshot.historyBefore, 5);
    assert.equal(hostRowReset.snapshot.truncated, true);
    assert.deepEqual(clientSnap.events, hostRowReset.snapshot.events);
    assert.equal(clientSnap.historyBefore, hostRowReset.snapshot.historyBefore);
    assert.equal(clientSnap.truncated, hostRowReset.snapshot.truncated);
  }

  // 2. Aggregate 832 KB byte cap: non-tail active text at index 0 followed by large subagent tool
  // creates an identical non-tail omission on host and client instead of host evicting index 0.
  const byteJournal = new NativeConversationJournal('host');
  let byteClient = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursorBase, sequence: 0 },
    snapshot: { ...page([]), historyBefore: 0, truncated: false },
  });
  const feedBytes = (ev: NativeSessionEvent) => {
    byteJournal.commit(page([ev]));
    byteClient = reduceNativeConversation(byteClient, {
      kind: 'delta',
      cursor: { ...cursorBase, sequence: ev.sequence },
      page: { cursor: ev.sequence, events: [ev] },
    });
  };
  for (let seq = 1; seq <= 8; seq += 1) {
    feedBytes(event(seq, 'a'.repeat(58_000)));
  }
  for (let seq = 9; seq <= 15; seq += 1) {
    feedBytes({
      ...event(seq),
      type: 'tool.completed',
      text: undefined,
      nativeId: `${subagentUuid}:call_${seq}`,
      tool: { name: 'big', kind: 'command', status: 'completed', output: 'z'.repeat(55_000) },
    });
  }
  // This text delta pushes aggregate projection bytes over 832 KB while target.bytes alone is ~464 KB.
  feedBytes(event(16, 'b'.repeat(50_000)));

  const hostByteReset = byteJournal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(hostByteReset.kind, 'reset');
  if (hostByteReset.kind === 'reset') {
    assert.equal(hostByteReset.snapshot.events[0]!.sequence, 1);
    assert.deepEqual(hostByteReset.snapshot.omissions, [
      { anchorSequence: 1, after: 15, through: 16 },
    ]);
    assert.equal(hostByteReset.snapshot.activePrefixAfter, 15);
    assert.deepEqual(byteClient.events, hostByteReset.snapshot.events);
    assert.deepEqual(byteClient.omissions, hostByteReset.snapshot.omissions);
    assert.equal(byteClient.historyBefore, hostByteReset.snapshot.historyBefore);

    // 3. Mirror reset() round-trip with non-tail omission must not leak stale omissions or
    // activePrefixAfter after a later command / turn clears them, and must scope activePrefixAfter
    // to the tail event's commandId.
    const mirror = new NativeConversationJournal('host');
    mirror.reset(hostByteReset.snapshot);
    // A subagent event from a DIFFERENT commandId must NOT surface command-1's omission as activePrefixAfter.
    mirror.commit(
      page([
        {
          ...event(17),
          commandId: 'command-2',
          type: 'tool.started',
          text: undefined,
          nativeId: `${subagentUuid}:call_other_cmd`,
          tool: { name: 'ls', kind: 'command', status: 'pending' },
        },
      ]),
    );
    const crossCmdReset = mirror.resume(undefined, WHOLE_PROJECTION);
    assert.equal(crossCmdReset.kind, 'reset');
    if (crossCmdReset.kind === 'reset') {
      assert.equal(crossCmdReset.snapshot.activePrefixAfter, undefined);
      assert.deepEqual(crossCmdReset.snapshot.omissions, [
        { anchorSequence: 1, after: 15, through: 16 },
      ]);
    }
    // Evicting the omitted non-tail anchor from the mirror clears omissions cleanly (no leak from boundedMetadata).
    for (let seq = 18; seq <= 34; seq += 1) {
      mirror.commit(
        page([
          {
            ...event(seq),
            commandId: 'command-2',
            type: 'tool.completed',
            text: undefined,
            nativeId: `call_parent_${seq}`,
            tool: {
              name: 'fill',
              kind: 'command',
              status: 'completed',
              output: 'y'.repeat(55_000),
            },
          },
        ]),
      );
    }
    const postEvict = mirror.resume(undefined, WHOLE_PROJECTION);
    assert.equal(postEvict.kind, 'reset');
    if (postEvict.kind === 'reset') {
      assert.equal(postEvict.snapshot.omissions, undefined);
      assert.equal(postEvict.snapshot.activePrefixAfter, undefined);
      assert.ok(postEvict.snapshot.events[0]!.sequence >= 17);
      assert.equal(postEvict.snapshot.historyBefore, postEvict.snapshot.events[0]!.sequence - 1);
    }
  }

  // 4. Old pre-target rows filling the 832 KB budget are evicted to keep a newer active card
  // intact (matching host and client) rather than prematurely omitting the active reply.
  const preTargetJournal = new NativeConversationJournal('host');
  let preTargetClient = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: { ...cursorBase, sequence: 0 },
    snapshot: { ...page([]), historyBefore: 0, truncated: false },
  });
  const feedPreTarget = (ev: NativeSessionEvent) => {
    preTargetJournal.commit(page([ev]));
    preTargetClient = reduceNativeConversation(preTargetClient, {
      kind: 'delta',
      cursor: { ...cursorBase, sequence: ev.sequence },
      page: { cursor: ev.sequence, events: [ev] },
    });
  };
  for (let seq = 1; seq <= 15; seq += 1) {
    feedPreTarget({
      ...event(seq),
      type: 'tool.completed',
      text: undefined,
      nativeId: `call_old_${seq}`,
      tool: { name: 'old', kind: 'command', status: 'completed', output: 'o'.repeat(55_000) },
    });
  }
  feedPreTarget(
    event(
      16,
      '```farmslot-card\n{"version":1,"kind":"visual","title":"Survives Old History","html":"<div>part1',
    ),
  );
  feedPreTarget({
    ...event(17),
    type: 'tool.completed',
    text: undefined,
    nativeId: `${subagentUuid}:call_sub`,
    tool: { name: 'ls', kind: 'command', status: 'completed', output: 'ok' },
  });
  feedPreTarget(event(18, ' ' + 'x'.repeat(20_000) + '</div>"}\n```'));

  const preTargetReset = preTargetJournal.resume(undefined, WHOLE_PROJECTION);
  assert.equal(preTargetReset.kind, 'reset');
  if (preTargetReset.kind === 'reset') {
    assert.equal(preTargetReset.snapshot.omissions, undefined);
    assert.deepEqual(preTargetClient.events, preTargetReset.snapshot.events);
    assert.equal(preTargetClient.historyBefore, preTargetReset.snapshot.historyBefore);
    const activeText = preTargetReset.snapshot.events.find((e) => e.sequence === 16)?.text ?? '';
    const card = parseInteractiveCards(activeText).find((s) => s.type === 'card');
    assert.ok(card && card.type === 'card' && card.card.kind === 'visual');
    assert.equal(card.card.title, 'Survives Old History');
  }

  // 5. Exact host === mirror === reset client parity when a subagent tool.output.delta follows
  // text -> subagent tool.started (the gap at seq 3 belongs to tool.started at seq 2, NOT seq 1).
  const outputDeltaHost = new NativeConversationJournal('host');
  outputDeltaHost.commit(page([event(1, 'hello')]));
  outputDeltaHost.commit(
    page([
      {
        ...event(2),
        type: 'tool.started',
        text: undefined,
        nativeId: `${subagentUuid}:call_stream`,
        tool: { name: 'tail', kind: 'command', status: 'in_progress' },
      },
    ]),
  );
  outputDeltaHost.commit(
    page([
      {
        ...event(3),
        type: 'tool.output.delta',
        text: undefined,
        nativeId: `${subagentUuid}:call_stream`,
        chunk: 'line 1\n',
      },
    ]),
  );
  const initialReset = outputDeltaHost.resume(undefined, WHOLE_PROJECTION);
  assert.equal(initialReset.kind, 'reset');
  if (initialReset.kind === 'reset') {
    assert.equal(initialReset.snapshot.coalescedThrough, undefined);
    const outputMirror = new NativeConversationJournal('host');
    outputMirror.reset(initialReset.snapshot);
    let outputClient = reduceNativeConversation(undefined, initialReset);

    // Push 399 parent tool rows (seq 4..402) so seq 1 is evicted; seq 2 (subagent tool) MUST survive identically on host, mirror, and client.
    for (let seq = 4; seq <= NATIVE_CONVERSATION_LIMITS.projectionRows + 2; seq += 1) {
      const ev: NativeSessionEvent = {
        ...event(seq),
        type: 'tool.started',
        text: undefined,
        nativeId: `call_parent_${seq}`,
        tool: { name: `tool-${seq}`, kind: 'command', status: 'completed' },
      };
      outputDeltaHost.commit(page([ev]));
      outputMirror.commit(page([ev]));
      outputClient = reduceNativeConversation(outputClient, {
        kind: 'delta',
        cursor: { ...cursorBase, sequence: seq },
        page: { cursor: seq, events: [ev] },
      });
    }
    const hostAfter = outputDeltaHost.resume(undefined, WHOLE_PROJECTION);
    const mirrorAfter = outputMirror.resume(undefined, WHOLE_PROJECTION);
    assert.equal(hostAfter.kind, 'reset');
    assert.equal(mirrorAfter.kind, 'reset');
    if (hostAfter.kind === 'reset' && mirrorAfter.kind === 'reset') {
      assert.equal(hostAfter.snapshot.events[0]!.sequence, 2);
      assert.equal(hostAfter.snapshot.historyBefore, 1);
      assert.deepEqual(mirrorAfter.snapshot.events, hostAfter.snapshot.events);
      assert.equal(mirrorAfter.snapshot.historyBefore, hostAfter.snapshot.historyBefore);
      assert.deepEqual(outputClient.events, hostAfter.snapshot.events);
      assert.equal(outputClient.historyBefore, hostAfter.snapshot.historyBefore);
    }
  }
});

test('NativeConversationJournal preserves async subagent lifecycle, inherited model, and usage across 400-row eviction and reset replay without splitting parent text', () => {
  const journal = new NativeConversationJournal('host');
  const childId = '33333333-4444-4555-8666-777777777777';
  const sessionWithModel = { ...session, model: 'gemini-4-neon-high' };
  const pageWithModel = (events: NativeSessionEvent[]): NativeSessionReadResult => ({
    session: sessionWithModel,
    events,
    commands: [],
    pendingRequests: [],
    cursor: events.at(-1)?.sequence ?? 0,
    hasMore: false,
  });

  // 1. Parent starts streaming text while subagent.started + subagent.updated interleave (must coalesce parent text!).
  journal.commit(
    pageWithModel([
      {
        ...event(1),
        type: 'session.started',
        text: undefined,
        data: { model: 'gemini-4-neon-high' },
      },
      event(2, 'Part A '),
      {
        ...event(3),
        type: 'subagent.started',
        text: undefined,
        nativeId: childId,
        subagent: {
          id: childId,
          childSessionId: childId,
          label: 'Background Worker',
          agentType: 'self',
          model: 'inherit',
          modelInherited: true,
          currentActivity: 'Reading file',
          async: true,
        },
      },
      event(4, 'Part B'),
      {
        ...event(5),
        type: 'subagent.updated',
        text: undefined,
        nativeId: childId,
        subagent: {
          id: childId,
          childSessionId: childId,
          currentActivity: 'Generating',
          usage: {
            inputTokens: 12_000,
            outputTokens: 1_000,
            tokens: 13_000,
            costUsd: 0.04,
            usageIncludedInParent: false,
          },
          async: true,
        },
      },
    ]),
  );

  // 2. Evict early rows past the 400-row projection window.
  for (let seq = 6; seq <= NATIVE_CONVERSATION_LIMITS.projectionRows + 12; seq += 1) {
    journal.commit(
      pageWithModel([
        {
          ...event(seq),
          type: 'tool.started',
          text: undefined,
          nativeId: `p-${seq}`,
          tool: { name: 'read_file', kind: 'file-read', status: 'completed' },
        },
      ]),
    );
  }

  const reset = journal.resume();
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    // Hydrate client via reduceNativeConversation and verify cumulative analytics survived eviction.
    let client = reduceNativeConversation(undefined, reset);
    const derivedBeforeClose = deriveNativeSessionAnalytics({
      session: sessionWithModel,
      events: client.events,
      cumulative: client.analytics,
    });
    assert.equal(derivedBeforeClose.subagentCount, 1);
    assert.equal(derivedBeforeClose.activeSubagentCount, 1);
    assert.equal(derivedBeforeClose.subagents[0]?.model, 'gemini-4-neon-high');
    assert.equal(derivedBeforeClose.subagents[0]?.modelInherited, true);
    assert.equal(derivedBeforeClose.subagents[0]?.currentActivity, 'Generating');
    assert.equal(derivedBeforeClose.totalTokens, 13_000);

    // Deliver late subagent.completed delta after eviction.
    const finalSeq = NATIVE_CONVERSATION_LIMITS.projectionRows + 13;
    const completedEv: NativeSessionEvent = {
      ...event(finalSeq),
      type: 'subagent.completed',
      text: undefined,
      nativeId: childId,
      subagent: {
        id: childId,
        childSessionId: childId,
        usage: {
          inputTokens: 25_000,
          outputTokens: 3_000,
          tokens: 28_000,
          costUsd: 0.09,
          usageIncludedInParent: false,
        },
        async: true,
      },
    };
    client = reduceNativeConversation(client, {
      kind: 'delta',
      cursor: {
        hostGeneration: 'host',
        executionNodeId: sessionWithModel.executionNodeId,
        sessionId: sessionWithModel.id,
        generation: sessionWithModel.generation,
        sequence: finalSeq,
      },
      page: { cursor: finalSeq, events: [completedEv] },
    });
    const derivedFinal = deriveNativeSessionAnalytics({
      session: sessionWithModel,
      events: client.events,
      cumulative: client.analytics,
    });
    assert.equal(derivedFinal.subagentCount, 1);
    assert.equal(derivedFinal.activeSubagentCount, 0);
    assert.equal(derivedFinal.subagents[0]?.status, 'completed');
    assert.equal(derivedFinal.totalTokens, 28_000);
    assert.ok(Math.abs((derivedFinal.costUsd ?? 0) - 0.09) < 1e-9);
  }
});
