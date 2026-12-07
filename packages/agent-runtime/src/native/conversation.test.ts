import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type {
  NativeConversationUpdate,
  NativeSessionEvent,
  NativeSessionReadResult,
} from '@farmslot/protocol';
import { MAX_TOOL_OUTPUT_DELTA_BYTES } from '@farmslot/protocol/client-cache';

import { updateConversation } from './manager/conversation-view.js';
import { NativeCommandReceipts } from './manager/types.js';
import {
  NativeConversationJournal,
  NativeConversationSubscription,
  splitNativeText,
} from './conversation.js';
import { compactEventDiagnostics } from './manager.js';
import { NativeWorkerHistory } from './worker-history.js';
import { discoverWorkspaceInstructionSources } from './workspace-files.js';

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
  for (const after of [
    { ...current, sequence: 0 },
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
  const reset = journal.resume();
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
  const reset = journal.resume();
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

test('discoverWorkspaceInstructionSources detects standard root instruction files without recursing', () => {
  const root = mkdtempSync(join(tmpdir(), 'farmslot-instructions-'));
  try {
    writeFileSync(join(root, 'AGENTS.md'), '# Agents\n');
    symlinkSync(join(root, 'AGENTS.md'), join(root, 'CLAUDE.md'));
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'nested', 'SOUL.md'), '# Nested ignored\n');
    mkdirSync(join(root, 'GEMINI.md')); // directory, not a file: must be ignored
    symlinkSync(join(root, 'missing.md'), join(root, '.cursorrules')); // dangling symlink: ignored

    assert.deepEqual(discoverWorkspaceInstructionSources(root), ['AGENTS.md', 'CLAUDE.md']);
    assert.deepEqual(discoverWorkspaceInstructionSources(join(root, 'does-not-exist')), []);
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
