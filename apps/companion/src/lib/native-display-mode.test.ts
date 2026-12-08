import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';
import { nativeTimeline, nativeTimelineRows } from '@farmslot/protocol/client-cache';

import { extractConversationArtifacts } from './native-artifacts';
import {
  nativeTranscriptItemKey,
  nativeTranscriptItemType,
  nativeTranscriptListForMode,
} from './native-conversation';
import {
  type AsyncStorageLike,
  buildQuietTimelineRows,
  loadNativeDisplayMode,
  NATIVE_DISPLAY_MODE_STORAGE_KEY,
  nativeDisplayModeLabel,
  nextNativeDisplayMode,
  normalizeNativeDisplayMode,
  resolveFoldOpenForMode,
  resolveThinkingOpenForMode,
  saveNativeDisplayMode,
} from './native-display-mode';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-comp',
    generation: '1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

test('Companion display mode normalization, cycling, and AsyncStorage persistence default to standard', async () => {
  assert.equal(normalizeNativeDisplayMode(null), 'standard');
  assert.equal(normalizeNativeDisplayMode('invalid'), 'standard');
  assert.equal(normalizeNativeDisplayMode('quiet'), 'quiet');
  assert.equal(normalizeNativeDisplayMode('verbose'), 'verbose');

  assert.equal(nextNativeDisplayMode('standard'), 'quiet');
  assert.equal(nextNativeDisplayMode('quiet'), 'verbose');
  assert.equal(nextNativeDisplayMode('verbose'), 'standard');
  assert.equal(nativeDisplayModeLabel('quiet'), 'Quiet');
  assert.equal(nativeDisplayModeLabel('standard'), 'Standard');
  assert.equal(nativeDisplayModeLabel('verbose'), 'Verbose');

  const backing = new Map<string, string>();
  const storage: AsyncStorageLike = {
    async getItem(key) {
      return backing.get(key) ?? null;
    },
    async setItem(key, value) {
      backing.set(key, value);
    },
  };
  assert.equal(await loadNativeDisplayMode(storage), 'standard');
  await saveNativeDisplayMode(storage, 'quiet');
  assert.equal(backing.get(NATIVE_DISPLAY_MODE_STORAGE_KEY), 'quiet');
  assert.equal(await loadNativeDisplayMode(storage), 'quiet');

  const failingStorage: AsyncStorageLike = {
    async getItem() {
      throw new Error('disk unavailable');
    },
    async setItem() {
      throw new Error('disk unavailable');
    },
  };
  assert.equal(await loadNativeDisplayMode(failingStorage), 'standard');
  await saveNativeDisplayMode(failingStorage, 'verbose');
});

test('Companion thinking and fold expansion default open in verbose mode and honor overrides', () => {
  assert.equal(resolveThinkingOpenForMode(5, false, {}, 'standard'), false);
  assert.equal(resolveThinkingOpenForMode(5, true, {}, 'standard'), true);
  assert.equal(resolveThinkingOpenForMode(5, false, {}, 'verbose'), true);
  assert.equal(resolveThinkingOpenForMode(5, false, { '5': false }, 'verbose'), false);

  const fold = { kind: 'work' as const, key: 12, label: 'Worked for 3s · 2 tools', tools: [7, 8] };
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), {}, 'standard'), false);
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), {}, 'verbose'), true);
  assert.equal(resolveFoldOpenForMode(12, fold, new Set(), { '12': false }, 'verbose'), false);
});

test('quiet mode collapses settled thinking + tools into one expandable pill and expands hidden rows inline', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Inspect status' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Reading state' }),
    event(3, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read config', kind: 'file-read', status: 'in_progress' },
    }),
    event(4, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read config', kind: 'file-read', status: 'completed' },
    }),
    event(5, 'text.delta', { commandId: 'c1', text: 'Everything is ready.' }),
    event(6, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);

  const collapsed = nativeTranscriptListForMode(rows, {
    mode: 'quiet',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  const quietItems = collapsed.items.filter((item) => item.kind === 'quiet-turn');
  assert.equal(quietItems.length, 1);
  const pill = quietItems[0]!;
  assert.equal(pill.streaming, false);
  assert.equal(pill.stepCount, 2);
  assert.match(pill.label, /^Worked .+ · 2 steps$/);
  assert.equal(nativeTranscriptItemKey(pill), pill.turnKey);
  assert.equal(nativeTranscriptItemType(pill), 'quiet-turn');
  assert.equal(
    collapsed.items.some(
      (item) =>
        item.kind === 'work' ||
        (item.kind === 'entry' && (item.entry.kind === 'thinking' || item.entry.kind === 'tool')),
    ),
    false,
  );

  // Expanding the quiet turn reveals the hidden thinking & tool rows inline right after the pill.
  const expanded = nativeTranscriptListForMode(rows, {
    mode: 'quiet',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set([pill.turnKey]),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  const pillIdx = expanded.items.findIndex((item) => item.kind === 'quiet-turn');
  assert.ok(pillIdx >= 0);
  const nextOne = expanded.items[pillIdx + 1];
  const nextTwo = expanded.items[pillIdx + 2];
  assert.equal(nextOne?.kind === 'entry' && nextOne.entry.kind, 'thinking');
  assert.equal(nextTwo?.kind === 'entry' && nextTwo.entry.kind, 'tool');
});

test('quiet mode shows live streaming phase line for active tools and omits pills when no activity occurred', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Ping' }),
    event(2, 'text.delta', { commandId: 'c1', text: 'Pong' }),
    event(3, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(4, 'command.submitted', { commandId: 'c2', text: 'Check tests' }),
    event(5, 'tool.started', {
      commandId: 'c2',
      nativeId: 't1',
      tool: { name: 'Bash', title: 'Checking status', kind: 'command', status: 'in_progress' },
    }),
  ];
  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);
  const quiet = buildQuietTimelineRows(rows, new Set(), 'running');
  const pills = quiet.filter((item) => item.kind === 'quiet-turn');
  assert.equal(pills.length, 1);
  assert.equal(pills[0]!.streaming, true);
  assert.equal(pills[0]!.label, 'Working · Checking status…');
});

test('Antigravity YOLO turn folds automatic bypass approvals and routine Turn completed in quiet/standard modes while keeping verbose auditable', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Check every node in the fleet' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Inspecting fleet status across nodes' }),
    event(3, 'plan.updated', {
      commandId: 'c1',
      plan: {
        kind: 'checklist',
        text: 'Fleet check',
        steps: [{ text: 'Scan nodes', status: 'completed' }],
      },
    }),
  ];
  let seq = 4;
  for (let i = 1; i <= 10; i += 1) {
    events.push(
      event(seq++, 'tool.started', {
        commandId: 'c1',
        nativeId: `t${i}`,
        tool: { name: 'Bash', title: `Check node ${i}`, kind: 'command', status: 'in_progress' },
      }),
      event(seq++, 'approval.resolved', {
        commandId: 'c1',
        request: { id: `auto-${i}`, title: `Run check ${i}` },
        data: { automatic: true, decision: 'approve', approvalMode: 'bypass' },
      }),
      event(seq++, 'tool.completed', {
        commandId: 'c1',
        nativeId: `t${i}`,
        tool: { name: 'Bash', title: `Check node ${i}`, kind: 'command', status: 'completed' },
      }),
    );
  }
  events.push(
    event(seq++, 'text.delta', { commandId: 'c1', text: 'All 10 nodes are healthy.' }),
    event(seq++, 'turn.completed', { commandId: 'c1', status: 'completed' }),
    event(seq++, 'turn.changes', {
      commandId: 'c1',
      changes: { files: [{ path: 'status.json', status: 'modified', additions: 2, deletions: 1 }] },
    }),
  );

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));

  // Quiet mode: ONLY [user, quiet-turn, assistant] — zero auto-approval or Turn completed noise!
  const quiet = nativeTranscriptListForMode(rows, {
    mode: 'quiet',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  assert.deepEqual(
    quiet.items.map((item) => (item.kind === 'entry' ? item.entry.kind : item.kind)),
    ['user', 'quiet-turn', 'assistant'],
  );
  const pill = quiet.items[1];
  assert.ok(pill && pill.kind === 'quiet-turn');
  assert.equal(pill.toolCount, 10);
  assert.equal(pill.thinkingCount, 1);
  assert.equal(pill.autoApprovalCount, 10);
  assert.equal(pill.stepCount, 11);
  assert.match(pill.label, /^Worked .+ · 11 steps$/);
  assert.equal(
    quiet.items.some(
      (item) =>
        item.kind === 'entry' && (item.entry.kind === 'resolution' || item.entry.kind === 'status'),
    ),
    false,
  );

  // Standard mode: automatic bypass approvals are folded behind the work fold when closed.
  const folds = new Map(
    rows.flatMap((row) => (row.kind === 'work' ? [[row.key, row] as const] : [])),
  );
  const standard = nativeTranscriptListForMode(rows, {
    mode: 'standard',
    foldIsOpen: (key) => resolveFoldOpenForMode(key, folds.get(key), new Set(), {}, 'standard'),
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  assert.equal(
    standard.items.some((item) => item.kind === 'entry' && item.entry.kind === 'resolution'),
    false,
  );
  const workItem = standard.items.find((item) => item.kind === 'work');
  assert.ok(workItem && workItem.kind === 'work');
  assert.match(workItem.label, /10 tools$/);

  // Verbose mode: work fold defaults open and every automatic approval is individually visible.
  const verbose = nativeTranscriptListForMode(rows, {
    mode: 'verbose',
    foldIsOpen: (key) => resolveFoldOpenForMode(key, folds.get(key), new Set(), {}, 'verbose'),
    expandedQuietTurns: new Set(),
    sessionState: 'idle',
    pendingCommandId: undefined,
    requests: [],
  });
  assert.equal(
    verbose.items.filter((item) => item.kind === 'entry' && item.entry.kind === 'resolution')
      .length,
    10,
  );
});

test('quiet and standard modes preserve denied resolutions, answered questions, errors, failed turns, and proposals', () => {
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Deploy changes' }),
    event(2, 'approval.resolved', {
      commandId: 'c1',
      request: { id: 'r-human-ok', title: 'Run yarn test' },
      response: { decision: 'approve' },
    }),
    event(3, 'approval.resolved', {
      commandId: 'c1',
      request: { id: 'r-deny', title: 'Run rm -rf /tmp' },
      response: { decision: 'deny' },
    }),
    event(4, 'approval.resolved', {
      commandId: 'c1',
      request: {
        id: 'r-q',
        title: 'Choose env',
        questions: [{ id: 'env', prompt: 'Environment?', options: [{ label: 'staging' }] }],
      },
      response: { answers: { env: ['staging'] } },
    }),
    event(5, 'plan.updated', {
      commandId: 'c1',
      plan: { kind: 'proposal', text: '1. Ship to staging' },
    }),
    event(6, 'error', { commandId: 'c1', text: 'Deployment hook timed out' }),
    event(7, 'turn.completed', { commandId: 'c1', status: 'failed' }),
    event(8, 'session.closed', { commandId: 'c1', status: 'failed', text: 'Session closed' }),
  ];

  const rows = nativeTimelineRows(nativeTimeline(events, { includeThinking: true }));

  const quiet = buildQuietTimelineRows(rows, new Set(), 'failed');
  const quietEntryKeys = quiet
    .filter((item): item is Extract<typeof item, { kind: 'entry' }> => item.kind === 'entry')
    .map((item) => item.key);
  // Human approval (key 2) folds in Quiet mode; denied (3), question (4), proposal (5), error (6), failed turn (7), closed (8) stay visible.
  assert.equal(quietEntryKeys.includes(2), false);
  assert.deepEqual(quietEntryKeys, [1, 3, 4, 5, 6, 7, 8]);

  // Standard mode keeps human-approved (2), denied (3), and answered question (4) visible top-level.
  const standard = nativeTranscriptListForMode(rows, {
    mode: 'standard',
    foldIsOpen: () => false,
    expandedQuietTurns: new Set(),
    sessionState: 'failed',
    pendingCommandId: undefined,
    requests: [],
  });
  const standardResolutions = standard.items.filter(
    (item) => item.kind === 'entry' && item.entry.kind === 'resolution',
  );
  assert.equal(standardResolutions.length, 3);
});

test('quiet mode shows a fresh pulsing live pill below an assistant reply when post-reply tools keep running', () => {
  const liveEvents: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Run background subagent' }),
    event(2, 'tool.started', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read plan', kind: 'file-read', status: 'in_progress' },
    }),
    event(3, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't1',
      tool: { name: 'Read', title: 'Read plan', kind: 'file-read', status: 'completed' },
    }),
    event(4, 'text.delta', {
      commandId: 'c1',
      text: 'Spawned subagent — waiting for verification results.',
    }),
    event(5, 'tool.started', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Subagent',
        title: 'Verifying PR checks',
        kind: 'command',
        status: 'in_progress',
      },
    }),
  ];

  const liveRows = nativeTimelineRows(nativeTimeline(liveEvents, { includeThinking: true }));
  const quietLive = buildQuietTimelineRows(liveRows, new Set(), 'running');
  assert.deepEqual(
    quietLive.map((item) => (item.kind === 'entry' ? item.entry.kind : item.kind)),
    ['user', 'quiet-turn', 'assistant', 'quiet-turn'],
  );
  const preReply = quietLive[1];
  const postReply = quietLive[3];
  assert.ok(preReply && preReply.kind === 'quiet-turn');
  assert.ok(postReply && postReply.kind === 'quiet-turn');
  assert.equal(preReply.streaming, false);
  assert.equal(preReply.toolCount, 1);
  assert.equal(postReply.streaming, true);
  assert.equal(postReply.toolCount, 1);
  assert.notEqual(preReply.turnKey, postReply.turnKey);
  assert.equal(postReply.label, 'Working · Verifying PR checks…');

  const settledEvents: NativeSessionEvent[] = [
    ...liveEvents,
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: 't2',
      tool: {
        name: 'Subagent',
        title: 'Verifying PR checks',
        kind: 'command',
        status: 'completed',
      },
    }),
    event(7, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];
  const settledRows = nativeTimelineRows(nativeTimeline(settledEvents, { includeThinking: true }));
  const quietSettled = buildQuietTimelineRows(settledRows, new Set(), 'idle');
  assert.deepEqual(
    quietSettled.map((item) => (item.kind === 'entry' ? item.entry.kind : item.kind)),
    ['user', 'quiet-turn', 'assistant', 'quiet-turn'],
  );
  const settledPost = quietSettled[3];
  assert.ok(settledPost && settledPost.kind === 'quiet-turn');
  assert.equal(settledPost.streaming, false);
});

test('Companion Quiet/Standard/Verbose modes and artifacts drawer keep one intact visual card across interleaved subagent tools', () => {
  const subagentUuid = 'ed2ef2da-1595-4d5a-9bb1-09d5a5e2494a';
  const events: NativeSessionEvent[] = [
    event(1, 'command.submitted', { commandId: 'c1', text: 'Show golden bank' }),
    event(2, 'thinking.delta', { commandId: 'c1', text: 'Drafting HTML card.' }),
    event(3, 'text.delta', {
      commandId: 'c1',
      text: '```farmslot-card\n{"version":1,"kind":"visual","title":"Golden Eval Bank","html":"<div>15 PRs',
    }),
    event(4, 'tool.started', {
      commandId: 'c1',
      nativeId: `${subagentUuid}:call_1127`,
      tool: { name: 'gh pr view', kind: 'command', status: 'pending' },
    }),
    event(5, 'approval.resolved', {
      commandId: 'c1',
      nativeId: 'string:195',
      request: { id: 'req-1', title: 'gh pr view' },
      data: { decision: 'approve', automatic: true, approvalMode: 'bypass' },
    }),
    event(6, 'tool.completed', {
      commandId: 'c1',
      nativeId: `${subagentUuid}:call_1127`,
      tool: { name: 'gh pr view', kind: 'command', status: 'completed', output: 'ok' },
    }),
    event(7, 'text.delta', {
      commandId: 'c1',
      text: ' across 3 teams</div>"}\n```',
    }),
    event(8, 'turn.completed', { commandId: 'c1', status: 'completed' }),
  ];

  const entries = nativeTimeline(events, { includeThinking: true });
  const rows = nativeTimelineRows(entries);
  for (const mode of ['quiet', 'standard', 'verbose'] as const) {
    const list = nativeTranscriptListForMode(rows, {
      mode,
      foldIsOpen: () => false,
      expandedQuietTurns: new Set(),
      sessionState: 'idle',
      pendingCommandId: undefined,
      requests: [],
    });
    const assistants = list.items.filter(
      (item) => item.kind === 'entry' && item.entry.kind === 'assistant',
    );
    assert.equal(assistants.length, 1, `expected 1 assistant bubble in ${mode} mode`);
  }

  const artifacts = extractConversationArtifacts(entries);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]!.kind, 'visual');
  assert.equal(artifacts[0]!.title, 'Golden Eval Bank');
});
