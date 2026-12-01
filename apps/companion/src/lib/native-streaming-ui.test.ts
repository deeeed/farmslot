import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent, NativeToolDiff, NativeTurnUsage } from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import {
  countUnifiedDiffLines,
  formatThinkingDuration,
  formatTurnTelemetryLabel,
  formatWorkFoldLabel,
  isThinkingRowStreaming,
  isToolEntryInProgress,
  isToolRowLive,
  nativeActivityGroupSummary,
  nativeThinkingHeaderLabel,
  nativeToolLiveTail,
  projectNativeTimeline,
  resolveLiveToolKeys,
  resolveStreamingThinkingKeys,
  resolveThinkingOpen,
  resolveTurnUsageByEntryKey,
  resolveWorkFoldLabels,
  summarizeToolDiffs,
} from './native-streaming-ui';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'session-1',
    generation: 'gen-1',
    sequence,
    type,
    commandId: 'cmd-1',
    at: '2026-12-01T00:00:00Z',
    ...extra,
  };
}

test('thinking auto-collapse transitions from streaming open to collapsed on assistant text and preserves manual toggles', () => {
  const prompt = event(1, 'command.submitted', { text: 'Explain state' });
  const t1 = event(2, 'thinking.delta', { text: 'Reading cache\n', durationMs: 1100 });
  const t2 = event(3, 'thinking.delta', { text: 'Checking reducer', durationMs: 2400 });

  const streamingRows = nativeTimelineRows(
    nativeTimeline([prompt, t1, t2], { includeThinking: true }),
  );
  const thinkingIndex = streamingRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'thinking',
  );
  assert.ok(thinkingIndex >= 0);
  const thinkingRow = streamingRows[thinkingIndex];
  assert.equal(thinkingRow.kind, 'entry');

  // Actively streaming: expanded by default, with formatted duration.
  assert.equal(isThinkingRowStreaming(streamingRows, thinkingIndex), true);
  assert.equal(resolveStreamingThinkingKeys(streamingRows).has(thinkingRow.key), true);
  assert.equal(resolveThinkingOpen(thinkingRow.key, true, {}), true);
  assert.equal(nativeThinkingHeaderLabel(thinkingRow.entry, true), 'Thinking · 2.4s');

  // Manual collapse while still streaming is respected.
  const collapsedOverride = { [String(thinkingRow.key)]: false };
  assert.equal(resolveThinkingOpen(thinkingRow.key, true, collapsedOverride), false);

  // Assistant text arrives: auto-collapses when no manual override exists.
  const t3 = event(4, 'thinking.delta', { text: ' ready', durationMs: 3800 });
  const answer = event(5, 'text.delta', { text: 'Here is the summary.' });
  const answeringRows = nativeTimelineRows(
    nativeTimeline([prompt, t1, t2, t3, answer], { includeThinking: true }),
  );
  const settledIndex = answeringRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'thinking',
  );
  const settledRow = answeringRows[settledIndex];
  assert.equal(settledRow.kind, 'entry');
  assert.equal(isThinkingRowStreaming(answeringRows, settledIndex), false);
  assert.equal(resolveStreamingThinkingKeys(answeringRows).has(settledRow.key), false);
  assert.equal(resolveThinkingOpen(settledRow.key, false, {}), false);
  assert.equal(nativeThinkingHeaderLabel(settledRow.entry, false), 'Thought for 3.8s');

  // Manual expand after auto-collapse stays open across subsequent deltas and turn completion.
  const expandedOverride = { [String(settledRow.key)]: true };
  assert.equal(resolveThinkingOpen(settledRow.key, false, expandedOverride), true);
  assert.equal(formatThinkingDuration(50), '<1s');
  assert.equal(formatThinkingDuration(65_000), '1m 5s');
});

test('running tools stream ANSI-stripped live tail output', () => {
  const started = event(1, 'tool.started', {
    nativeId: 'cmd-1',
    tool: { name: 'bash', kind: 'command', command: 'yarn test', status: 'in_progress' },
  });
  const chunk1 = event(2, 'tool.output.delta', {
    nativeId: 'cmd-1',
    chunk: '\x1b[32mPASS\x1b[0m a.test.ts\n',
    stream: 'stdout',
  });
  const chunk2 = event(3, 'tool.output.delta', {
    nativeId: 'cmd-1',
    chunk: '\x1b[33mWARN\x1b[0m b.test.ts\n',
    stream: 'stderr',
  });
  const timeline = nativeTimeline([started, chunk1, chunk2], { includeThinking: true });
  assert.equal(isToolEntryInProgress(timeline[0]), true);

  const tail = nativeToolLiveTail(timeline[0].event.tool, { maxLines: 4 });
  assert.ok(tail);
  assert.equal(tail.text, 'PASS a.test.ts\nWARN b.test.ts');
  assert.ok(!tail.text.includes('\x1b'));

  const completed = event(4, 'tool.completed', {
    nativeId: 'cmd-1',
    tool: {
      name: 'bash',
      kind: 'command',
      command: 'yarn test',
      output: 'done',
      status: 'completed',
    },
  });
  const doneTimeline = nativeTimeline([started, chunk1, chunk2, completed], {
    includeThinking: true,
  });
  assert.equal(isToolEntryInProgress(doneTimeline[0]), false);
});

test('tool diff summaries classify compact vs large diffs cleanly', () => {
  const small: NativeToolDiff = {
    path: 'src/index.ts',
    oldText: 'export const a = 1;\n',
    newText: 'export const a = 2;\nexport const b = 3;\n',
  };
  const smallSummary = summarizeToolDiffs([small]);
  assert.ok(smallSummary);
  assert.equal(smallSummary.compact, true);
  assert.equal(smallSummary.additions, 2);
  assert.equal(smallSummary.deletions, 1);
  assert.equal(smallSummary.label, '+2 −1');

  const big: NativeToolDiff = {
    path: 'src/huge.ts',
    oldText: Array.from({ length: 70 }, (_, idx) => `old ${idx}`).join('\n'),
    newText: Array.from({ length: 70 }, (_, idx) => `new ${idx}`).join('\n'),
  };
  let patchCalls = 0;
  const bigSummary = summarizeToolDiffs([big], () => {
    patchCalls++;
    return '';
  });
  assert.ok(bigSummary);
  assert.equal(bigSummary.compact, false);
  assert.equal(bigSummary.deferred, true);
  assert.equal(patchCalls, 0, 'over-budget diff must not eagerly generate a unified patch');

  // Markdown `---` rule deletion (`----`) and `++counter` addition (`+++counter`) inside hunks.
  const tricky: NativeToolDiff = {
    path: 'README.md',
    oldText: 'heading\n---\n',
    newText: 'heading\n++counter\n',
  };
  const trickySummary = summarizeToolDiffs([tricky]);
  assert.ok(trickySummary);
  assert.equal(trickySummary.additions, 1);
  assert.equal(trickySummary.deletions, 1);
  assert.equal(trickySummary.label, '+1 −1');
  assert.deepEqual(
    countUnifiedDiffLines(
      [
        'diff --git a/doc.md b/doc.md',
        '--- a/doc.md',
        '+++ b/doc.md',
        '@@ -1,2 +1,2 @@',
        ' title',
        '----',
        '+++counter',
      ].join('\n'),
    ),
    { additions: 1, deletions: 1, totalLines: 7 },
  );
});

test('activity group summary enriches work fold headers for read/search folds', () => {
  const read = (seq: number, path: string): NativeSessionEvent =>
    event(seq, 'tool.completed', {
      nativeId: `r-${seq}`,
      tool: { name: 'read', kind: 'file-read', paths: [path], status: 'completed' },
    });
  const search = (seq: number, path: string): NativeSessionEvent =>
    event(seq, 'tool.completed', {
      nativeId: `s-${seq}`,
      tool: { name: 'grep', kind: 'search', paths: [path], status: 'completed' },
    });
  const bash = (seq: number): NativeSessionEvent =>
    event(seq, 'tool.completed', {
      nativeId: `b-${seq}`,
      tool: { name: 'bash', kind: 'command', command: 'yarn lint', status: 'completed' },
    });

  assert.equal(
    nativeActivityGroupSummary([
      read(1, 'a.ts').tool,
      read(2, 'b.ts').tool,
      read(3, 'c.ts').tool,
      read(4, 'd.ts').tool,
    ]),
    'Explored 4 files',
  );
  assert.equal(
    nativeActivityGroupSummary([search(1, 'q1').tool, search(2, 'q2').tool, search(3, 'q3').tool]),
    'Searched 3 queries',
  );
  assert.equal(
    formatWorkFoldLabel('Worked for 5s · 3 tools', [
      read(1, 'a.ts').tool,
      read(2, 'b.ts').tool,
      bash(3).tool,
    ]),
    'Worked for 5s · 3 tools · Explored 2 files',
  );
  // Single non-explore tool keeps original label unchanged.
  assert.equal(
    formatWorkFoldLabel('Worked for 2s · 1 tool', [bash(1).tool]),
    'Worked for 2s · 1 tool',
  );

  const rows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { text: 'Inspect files' }),
        read(2, 'src/a.ts'),
        read(3, 'src/b.ts'),
        read(4, 'src/c.ts'),
        read(5, 'src/d.ts'),
        event(6, 'turn.completed', { status: 'completed', at: '2026-12-01T00:00:06Z' }),
      ],
      { includeThinking: true },
    ),
  );
  const workRow = rows.find((row) => row.kind === 'work');
  assert.ok(workRow);
  const labels = resolveWorkFoldLabels(rows);
  assert.equal(labels.get(workRow.key), 'Worked for 6s · Explored 4 files');
});

test('turn telemetry resolves usage onto assistant entries and formats local and hosted labels', () => {
  const localUsage: NativeTurnUsage = {
    inputTokens: 800,
    outputTokens: 240,
    tokensPerSecond: 68,
    costUsd: 0,
    local: true,
  };
  const hostedUsage: NativeTurnUsage = {
    inputTokens: 1200,
    outputTokens: 420,
    tokensPerSecond: 54,
    costUsd: 0.012,
  };
  assert.equal(formatTurnTelemetryLabel(localUsage), '800 in · 240 out · 68 tok/s · local');
  assert.equal(formatTurnTelemetryLabel(hostedUsage), '1.2k in · 420 out · 54 tok/s · $0.01');

  const rows = nativeTimelineRows(
    nativeTimeline(
      [
        event(1, 'command.submitted', { text: 'Hello' }),
        event(2, 'text.delta', { text: 'Hi there.' }),
        event(3, 'turn.completed', { status: 'completed', usage: localUsage }),
      ],
      { includeThinking: true },
    ),
  );
  const usageMap = resolveTurnUsageByEntryKey(rows);
  assert.equal(usageMap.size, 1);
  const assistant = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'assistant');
  assert.ok(assistant?.kind === 'entry');
  assert.deepEqual(usageMap.get(assistant.key), localUsage);
});

test('initial Companion history render with no previous memo includes thinking rows and preserves identity on updates', () => {
  const prompt = event(1, 'command.submitted', { text: 'Inspect' });
  const t1 = event(2, 'thinking.delta', { text: 'Checking files', durationMs: 900 });
  const initial = projectNativeTimeline([prompt, t1], undefined);
  assert.deepEqual(
    initial.map((entry) => entry.kind),
    ['user', 'thinking'],
  );
  assert.equal(initial[1].text, 'Checking files');

  const t2 = event(3, 'thinking.delta', { text: ' done', durationMs: 1400 });
  const updated = projectNativeTimeline([prompt, t1, t2], initial);
  assert.equal(updated[0], initial[0], 'unchanged user entry keeps identity');
  assert.equal(updated[1].text, 'Checking files done');
});

test('unfinished tools stop reporting live once a turn or session closes', () => {
  const started = event(2, 'tool.started', {
    nativeId: 'bash-1',
    tool: {
      name: 'bash',
      kind: 'command',
      command: 'yarn test',
      status: 'in_progress',
      output: 'step 1\n',
    },
  });
  const liveRows = nativeTimelineRows(
    projectNativeTimeline([event(1, 'command.submitted', { text: 'Run' }), started]),
  );
  const liveIndex = liveRows.findIndex((row) => row.kind === 'entry' && row.entry.kind === 'tool');
  assert.equal(isToolRowLive(liveRows, liveIndex, 'running'), true);
  assert.equal(resolveLiveToolKeys(liveRows, 'running').has(started.sequence), true);
  assert.equal(resolveLiveToolKeys(liveRows, 'closed').has(started.sequence), false);

  const closedRows = nativeTimelineRows(
    projectNativeTimeline([
      event(1, 'command.submitted', { text: 'Run' }),
      started,
      event(3, 'session.closed', { status: 'interrupted' }),
    ]),
  );
  const closedIndex = closedRows.findIndex(
    (row) => row.kind === 'entry' && row.entry.kind === 'tool',
  );
  assert.equal(isToolRowLive(closedRows, closedIndex, 'closed'), false);
  assert.equal(resolveLiveToolKeys(closedRows, 'running').has(started.sequence), false);
});

test('steering messages inside an active turn keep telemetry attached to the turn assistant entry', () => {
  const usage: NativeTurnUsage = {
    inputTokens: 900,
    outputTokens: 300,
    tokensPerSecond: 60,
    local: true,
  };
  const rows = nativeTimelineRows(
    projectNativeTimeline([
      event(1, 'command.submitted', { commandId: 'cmd-1', text: 'First prompt' }),
      event(2, 'text.delta', { commandId: 'cmd-1', text: 'Partial answer.' }),
      event(3, 'command.accepted', { commandId: 'cmd-steer', text: 'Steer into details' }),
      event(4, 'turn.completed', { commandId: 'cmd-1', status: 'completed', usage }),
    ]),
  );
  const usageMap = resolveTurnUsageByEntryKey(rows);
  const assistant = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'assistant');
  const status = rows.find((row) => row.kind === 'entry' && row.entry.kind === 'status');
  assert.ok(assistant?.kind === 'entry');
  assert.ok(status?.kind === 'entry');
  assert.deepEqual(usageMap.get(assistant.key), usage);
  assert.equal(usageMap.get(status.key), undefined);
});
