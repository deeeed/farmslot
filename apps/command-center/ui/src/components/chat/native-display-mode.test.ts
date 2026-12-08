import assert from 'node:assert/strict';
import test from 'node:test';

import { html } from 'lit';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import { litText } from '../../testing/lit-text.js';

import { extractConversationArtifacts } from './native-artifacts-drawer.js';
import {
  buildNativeDisplayRowsForMode,
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  nativeDisplayModeLabel,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  readNativeDisplayMode,
  renderQuietTurnPill,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  resolveToolExpandedForMode,
  type StorageLike,
  writeNativeDisplayMode,
} from './native-display-mode.js';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    generation: '1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

test('display mode normalization, cycling, and localStorage persistence default safely to standard', () => {
  assert.equal(normalizeNativeDisplayMode(undefined), 'standard');
  assert.equal(normalizeNativeDisplayMode('bogus'), 'standard');
  assert.equal(normalizeNativeDisplayMode('quiet'), 'quiet');
  assert.equal(normalizeNativeDisplayMode('verbose'), 'verbose');

  assert.equal(nextNativeDisplayMode('standard'), 'quiet');
  assert.equal(nextNativeDisplayMode('quiet'), 'verbose');
  assert.equal(nextNativeDisplayMode('verbose'), 'standard');
  assert.equal(nativeDisplayModeLabel('quiet'), 'Quiet');
  assert.equal(nativeDisplayModeLabel('standard'), 'Standard');
  assert.equal(nativeDisplayModeLabel('verbose'), 'Verbose');

  const backing = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value);
    },
  };
  assert.equal(readNativeDisplayMode(storage), 'standard');
  assert.equal(writeNativeDisplayMode('quiet', storage), true);
  assert.equal(backing.get(NATIVE_DISPLAY_MODE_STORAGE_KEY), 'quiet');
  assert.equal(readNativeDisplayMode(storage), 'quiet');

  const brokenStorage: StorageLike = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  assert.equal(readNativeDisplayMode(brokenStorage), 'standard');
  assert.equal(writeNativeDisplayMode('verbose', brokenStorage), false);
});

test('thinking, work fold, and tool expansion respect verbose defaults and manual overrides', () => {
  const overrides = new Map<number, boolean>();
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'standard'), false);
  assert.equal(resolveThinkingOpenForMode(10, true, overrides, 'standard'), true);
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'verbose'), true);
  overrides.set(10, false);
  assert.equal(resolveThinkingOpenForMode(10, false, overrides, 'verbose'), false);

  const fold = {
    kind: 'work' as const,
    key: 20,
    label: 'Worked for 4s · 2 tools',
    tools: [11, 12],
  };
  assert.equal(resolveFoldOpenForMode(20, fold, new Set(), new Map(), 'standard'), false);
  assert.equal(resolveFoldOpenForMode(20, fold, new Set(), new Map(), 'verbose'), true);
  assert.equal(
    resolveFoldOpenForMode(20, fold, new Set(), new Map([[20, false]]), 'verbose'),
    false,
  );

  assert.equal(resolveToolExpandedForMode(11, 'standard', new Set(), new Set()), false);
  assert.equal(resolveToolExpandedForMode(11, 'standard', new Set(['tool:11']), new Set()), true);
  assert.equal(resolveToolExpandedForMode(11, 'verbose', new Set(), new Set()), true);
  assert.equal(resolveToolExpandedForMode(11, 'verbose', new Set(), new Set(['tool:11'])), false);
});

test('quiet mode collapses a settled turn thinking + tools + work fold into a single expandable summary pill', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Check fleet status' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Checking nodes first' }),
    event(3, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read status', kind: 'file-read', status: 'in_progress' },
    }),
    event(4, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read status', kind: 'file-read', status: 'completed' },
    }),
    event(5, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Grep', title: 'Search logs', kind: 'search', status: 'in_progress' },
    }),
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Grep', title: 'Search logs', kind: 'search', status: 'completed' },
    }),
    event(7, 'text.delta', { commandId: 'c1', text: 'All nodes are healthy.' }),
    event(8, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'idle',
  });

  const quietPills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(quietPills.length, 1);
  const pill = quietPills[0]!;
  assert.equal(pill.streaming, false);
  assert.equal(pill.stepCount, 3);
  assert.equal(pill.thinkingCount, 1);
  assert.equal(pill.toolCount, 2);
  assert.match(pill.label, /^Worked .+ · 3 steps$/);
  assert.equal(
    quietRows.some((row) => row.kind === 'work'),
    false,
  );
  assert.equal(
    quietRows.some(
      (row) =>
        row.kind === 'entry' &&
        (row.row.entry.kind === 'thinking' || row.row.entry.kind === 'tool'),
    ),
    false,
  );
  assert.equal(
    quietRows.some((row) => row.kind === 'entry' && row.row.entry.kind === 'assistant'),
    true,
  );

  // Collapsed pill renders summary without details; expanded pill renders hidden entries inline.
  const collapsedMarkup = litText(
    renderQuietTurnPill({
      item: pill,
      expanded: false,
      onToggle: () => {},
      renderHiddenEntry: ({ row }) => html`<div class="hidden-step">${row.entry.kind}</div>`,
    }),
  );
  assert.match(collapsedMarkup, /native-quiet-turn-pill/);
  assert.doesNotMatch(collapsedMarkup, /native-quiet-turn-details/);

  const expandedMarkup = litText(
    renderQuietTurnPill({
      item: pill,
      expanded: true,
      onToggle: () => {},
      renderHiddenEntry: ({ row }) => html`<div class="hidden-step">${row.entry.kind}</div>`,
    }),
  );
  assert.match(expandedMarkup, /native-quiet-turn-details/);
  assert.match(expandedMarkup, /thinking/);
  assert.match(expandedMarkup, /tool/);
});

test('quiet mode shows live phase line while streaming and omits pills on pure chat turns', () => {
  const streamingEvents: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Simple hello' }),
    event(2, 'text.delta', { commandId: 'c1', text: 'Hi there!' }),
    event(3, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(4, 'command.submitted', { commandId: 'c2', text: 'Check git status' }),
    event(5, 'thinking.delta', { commandId: 'c2', text: 'Need to inspect repo' }),
    event(6, 'tool.started', {
      commandId: 'c2',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Checking status', kind: 'command', status: 'in_progress' },
    }),
  ];

  const entries = nativeTimeline(streamingEvents, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'running',
  });
  const quietPills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(quietPills.length, 1);
  assert.equal(quietPills[0]!.streaming, true);
  assert.equal(quietPills[0]!.label, 'Working · Checking status…');

  // Verbose mode keeps individual tools flat without collapsing consecutive explore tools.
  const verboseRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'verbose',
    sessionState: 'running',
  });
  assert.equal(
    verboseRows.some((row) => row.kind === 'activity-group' || row.kind === 'quiet-turn'),
    false,
  );
});

test('quiet mode keeps steered user messages inside the live turn and uses stable entry-based turn keys', () => {
  const events: NativeSessionEvent[] = [
    event(10, 'command.submitted', { commandId: 'c1', text: 'Run checks' }),
    event(11, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Running unit tests', kind: 'command', status: 'in_progress' },
    }),
    event(12, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Running unit tests', kind: 'command', status: 'completed' },
    }),
    event(13, 'command.submitted', { commandId: 'c2', text: 'Also check build' }),
    event(14, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: { name: 'Bash', title: 'Building bundle', kind: 'command', status: 'in_progress' },
    }),
  ];

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));
  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'running',
  });
  const pills = quietRows.filter((row) => row.kind === 'quiet-turn');
  assert.equal(pills.length, 1);
  assert.equal(pills[0]!.streaming, true);
  assert.equal(pills[0]!.toolCount, 2);
  assert.equal(pills[0]!.turnKey, 'quiet-turn:11');
  assert.equal(
    quietRows.filter((row) => row.kind === 'entry' && row.row.entry.kind === 'user').length,
    2,
  );
});

test('Antigravity YOLO turn folds automatic bypass approvals and routine Turn completed across quiet and standard modes while verbose shows all', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Audit all 10 services' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Scanning service configs first' }),
    event(3, 'plan.updated', {
      commandId: 'c1',
      plan: {
        kind: 'checklist',
        text: 'Audit',
        steps: [{ text: 'Inspect configs', status: 'completed' }],
      },
    }),
  ];
  let seq = 4;
  for (let i = 1; i <= 10; i += 1) {
    events.push(
      event(seq++, 'tool.started', {
        commandId: 'c1',
        nativeId: `read-${i}`,
        tool: {
          name: 'Read',
          title: `Read service-${i}.ts`,
          kind: 'file-read',
          paths: [`src/service-${i}.ts`],
          status: 'in_progress',
        },
      }),
      event(seq++, 'approval.resolved', {
        commandId: 'c1',
        request: { id: `auto-${i}`, title: `Read service-${i}.ts` },
        data: { automatic: true, decision: 'approve', approvalMode: 'bypass' },
      }),
      event(seq++, 'tool.completed', {
        commandId: 'c1',
        nativeId: `read-${i}`,
        tool: {
          name: 'Read',
          title: `Read service-${i}.ts`,
          kind: 'file-read',
          paths: [`src/service-${i}.ts`],
          status: 'completed',
        },
      }),
    );
  }
  events.push(
    event(seq++, 'approval.resolved', {
      commandId: 'c1',
      request: { id: 'human-deny', title: 'Run destructive command' },
      response: { decision: 'deny' },
    }),
    event(seq++, 'text.delta', { commandId: 'c1', text: 'Audit complete across all 10 services.' }),
    event(seq++, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(seq++, 'turn.changes', {
      commandId: 'c1',
      changes: { files: [{ path: 'report.md', status: 'added', additions: 12, deletions: 0 }] },
    }),
  );

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));

  // Quiet mode: user + single quiet-turn pill + denied resolution + assistant (zero auto-approvals or Turn completed).
  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'idle',
  });
  assert.deepEqual(
    quietRows.map((row) => (row.kind === 'entry' ? row.row.entry.kind : row.kind)),
    ['user', 'quiet-turn', 'resolution', 'assistant'],
  );
  const pill = quietRows[1];
  assert.ok(pill && pill.kind === 'quiet-turn');
  assert.equal(pill.toolCount, 10);
  assert.equal(pill.thinkingCount, 1);
  assert.equal(pill.autoApprovalCount, 10);
  assert.equal(pill.stepCount, 11);
  assert.match(pill.label, /^Worked .+ · 11 steps$/);
  assert.equal(
    quietRows.some(
      (row) =>
        row.kind === 'entry' &&
        (row.row.entry.kind === 'status' ||
          (row.row.entry.kind === 'resolution' &&
            row.row.entry.text.startsWith('Automatically approved'))),
    ),
    false,
  );

  // Standard mode: automatic bypass approvals are folded inside the work fold (and absorbed into explore activity-group),
  // while the denied resolution stays top-level (`fold === undefined`).
  const standardRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'standard',
    sessionState: 'idle',
  });
  const workRow = standardRows.find((row) => row.kind === 'work');
  assert.ok(workRow && workRow.kind === 'work');
  const unfoldedAutoApprovals = standardRows.filter(
    (row) =>
      row.kind === 'entry' &&
      row.row.entry.kind === 'resolution' &&
      row.row.entry.text.startsWith('Automatically approved') &&
      row.row.fold === undefined,
  );
  assert.equal(unfoldedAutoApprovals.length, 0);
  const activityGroup = standardRows.find((row) => row.kind === 'activity-group');
  assert.ok(activityGroup && activityGroup.kind === 'activity-group');
  assert.equal(activityGroup.summary, 'Explored 10 files');
  assert.equal(activityGroup.fold, workRow.key);
  const deniedRow = standardRows.find(
    (row) =>
      row.kind === 'entry' &&
      row.row.entry.kind === 'resolution' &&
      row.row.entry.event.request?.id === 'human-deny',
  );
  assert.ok(deniedRow && deniedRow.kind === 'entry');
  assert.equal(deniedRow.row.fold, undefined);

  // Verbose mode: no activity-group or quiet-turn, work fold defaults open, and all 10 automatic approvals render individually.
  const verboseRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'verbose',
    sessionState: 'idle',
  });
  assert.equal(
    verboseRows.some((row) => row.kind === 'activity-group' || row.kind === 'quiet-turn'),
    false,
  );
  assert.equal(
    verboseRows.filter(
      (row) =>
        row.kind === 'entry' &&
        row.row.entry.kind === 'resolution' &&
        row.row.entry.text.startsWith('Automatically approved'),
    ).length,
    10,
  );
  assert.equal(
    resolveFoldOpenForMode(workRow.key, workRow.row, new Set(), new Map(), 'verbose'),
    true,
  );
});

test('quiet mode keeps errors, failed/interrupted turns, session.closed, answered questions, and plan proposals visible', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Check deploy' }),
    event(2, 'approval.resolved', {
      commandId: 'c1',
      request: { id: 'ok', title: 'Run test' },
      response: { decision: 'approve' },
    }),
    event(3, 'approval.resolved', {
      commandId: 'c1',
      request: {
        id: 'q1',
        title: 'Pick cluster',
        questions: [{ id: 'cluster', prompt: 'Cluster?', options: [{ label: 'prod' }] }],
      },
      response: { answers: { cluster: ['prod'] } },
    }),
    event(4, 'plan.updated', {
      commandId: 'c1',
      plan: { kind: 'proposal', text: '1. Roll out cleanly' },
    }),
    event(5, 'error', { commandId: 'c1', text: 'Upstream timed out' }),
    event(6, 'turn.completed', { commandId: 'c1', status: 'interrupted' }),
    event(7, 'session.closed', { commandId: 'c1', status: 'failed', text: 'Runner exited' }),
  ];
  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));
  const quietRows = buildNativeDisplayRowsForMode(rows, {
    mode: 'quiet',
    sessionState: 'failed',
  });
  const entryKeys = quietRows
    .filter((row): row is Extract<typeof row, { kind: 'entry' }> => row.kind === 'entry')
    .map((row) => row.key);
  assert.deepEqual(entryKeys, [1, 3, 4, 5, 6, 7]);
});

test('quiet mode renders a fresh live pulsing pill beneath an assistant reply when post-reply tools continue running', () => {
  const liveEvents: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Ship the fix with a subagent' }),
    event(2, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Inspect files', kind: 'file-read', status: 'in_progress' },
    }),
    event(3, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Inspect files', kind: 'file-read', status: 'completed' },
    }),
    event(4, 'text.delta', {
      commandId: 'c1',
      text: 'Launched background subagent to implement and verify.',
    }),
    event(5, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Subagent',
        title: 'Running verification suite',
        kind: 'command',
        status: 'in_progress',
      },
    }),
  ];

  const liveRows = nativeTimelineRows(nativeTimeline(liveEvents, { includeThinking: true }));
  const quietLive = buildNativeDisplayRowsForMode(liveRows, {
    mode: 'quiet',
    sessionState: 'running',
  });

  assert.deepEqual(
    quietLive.map((row) => (row.kind === 'entry' ? row.row.entry.kind : row.kind)),
    ['user', 'quiet-turn', 'assistant', 'quiet-turn'],
  );
  const beforeReply = quietLive[1];
  const afterReply = quietLive[3];
  assert.ok(beforeReply && beforeReply.kind === 'quiet-turn');
  assert.ok(afterReply && afterReply.kind === 'quiet-turn');
  assert.equal(beforeReply.streaming, false);
  assert.equal(beforeReply.toolCount, 1);
  assert.equal(afterReply.streaming, true);
  assert.equal(afterReply.toolCount, 1);
  assert.notEqual(beforeReply.turnKey, afterReply.turnKey);
  assert.equal(afterReply.label, 'Working · Running verification suite…');

  // Once the post-reply tool and turn finish, both pills settle cleanly without losing order.
  const settledEvents: NativeSessionEvent[] = [
    ...liveEvents,
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Subagent',
        title: 'Running verification suite',
        kind: 'command',
        status: 'completed',
      },
    }),
    event(7, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];
  const settledRows = nativeTimelineRows(nativeTimeline(settledEvents, { includeThinking: true }));
  const quietSettled = buildNativeDisplayRowsForMode(settledRows, {
    mode: 'quiet',
    sessionState: 'idle',
  });
  assert.deepEqual(
    quietSettled.map((row) => (row.kind === 'entry' ? row.row.entry.kind : row.kind)),
    ['user', 'quiet-turn', 'assistant', 'quiet-turn'],
  );
  const settledAfter = quietSettled[3];
  assert.ok(settledAfter && settledAfter.kind === 'quiet-turn');
  assert.equal(settledAfter.streaming, false);
});

test('Quiet, Standard, and Verbose modes render one intact assistant visual card across interleaved subagent tools', () => {
  const subagentUuid = '6b2c6e0c-0d70-4410-9887-aa6fc2d85cf0';
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Show golden eval bank' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Laying out 15 tickets.' }),
    event(3, 'text.delta', {
      commandId: 'c1',
      text: 'Summary:\n\n```farmslot-card\n{"version":1,"kind":"visual","title":"Golden Eval Bank","html":"<div>Part 1',
    }),
    event(4, 'tool.started', {
      commandId: 'c1',
      nativeId: `${subagentUuid}:call_6857`,
      tool: { name: 'ls packages/protocol', kind: 'command', status: 'pending' },
    }),
    event(5, 'approval.resolved', {
      commandId: 'c1',
      nativeId: 'string:198',
      request: { id: 'req-1', title: 'ls packages/protocol' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    }),
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: `${subagentUuid}:call_6857`,
      tool: { name: 'ls packages/protocol', kind: 'command', status: 'completed', output: 'ok' },
    }),
    event(7, 'text.delta', {
      commandId: 'c1',
      text: ' + Part 2</div>"}\n```',
    }),
    event(8, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);
  for (const mode of ['quiet', 'standard', 'verbose'] as const) {
    const display = buildNativeDisplayRowsForMode(rows, { mode, sessionState: 'idle' });
    const assistantRows = display.filter(
      (item): item is Extract<typeof item, { kind: 'entry' }> =>
        item.kind === 'entry' && item.row.entry.kind === 'assistant',
    );
    assert.equal(assistantRows.length, 1, `expected 1 assistant bubble in ${mode} mode`);
  }

  const artifacts = extractConversationArtifacts(entries);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]!.kind, 'visual');
  assert.equal(artifacts[0]!.title, 'Golden Eval Bank');
});
