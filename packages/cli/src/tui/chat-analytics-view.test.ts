import assert from 'node:assert/strict';
import test from 'node:test';

import { stripTerminalSequences, Text, visibleWidth } from '@earendil-works/pi-tui';

import {
  accumulateNativeSessionAnalytics,
  deriveNativeSessionAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import {
  composeTuiComposerPromptWithSubagents,
  formatTuiActiveSubagentsTray,
  formatTuiAnalyticsHeaderSegments,
  formatTuiQueuedFollowUpsTray,
  formatTuiStatsReport,
  resolveLocalNoticeAction,
  resolveTuiComposerPrompt,
} from './chat-analytics-view.js';
import { buildChatHeaderViewModel, parseChatComposerInput } from './chat-view-model.js';

const plainStyle = {
  green: (s: string) => s,
  yellow: (s: string) => s,
  red: (s: string) => s,
  dim: (s: string) => s,
  cyan: (s: string) => s,
};

const sampleSession: NativeSessionInfo = {
  id: 'sess-analytics-1',
  generation: 'gen-1',
  hostPid: 100,
  runner: 'pi',
  nativeSessionId: 'native-1',
  ownerPrincipalId: 'owner-1',
  executionNodeId: 'local',
  accountContextId: 'acct-1',
  cwd: '/tmp/repo',
  executable: 'pi',
  version: '1.0.0',
  model: 'claude-sonnet-4-6',
  mode: 'default',
  accountMode: 'native',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
  contextCompactions: [
    {
      operationId: 'op-1',
      lineageId: 'lin-1',
      packetDigest: 'dig-1',
      nativeSessionId: 'native-1',
      focusSha256: 'sha-1',
      status: 'confirmed',
      requestedAt: '2026-12-07T00:01:00.000Z',
      evidence: {
        nativeSessionId: 'native-1',
        boundaryId: 'b-1',
        completedAt: '2026-12-07T00:01:02.000Z',
        preTokens: 150_000,
        postTokens: 48_000,
      },
    },
  ],
  state: 'idle',
};

const sampleEvents: NativeSessionEvent[] = [
  {
    sessionId: 'sess-analytics-1',
    sequence: 1,
    generation: 'gen-1',
    at: '2026-12-07T00:00:05.000Z',
    type: 'turn.usage',
    commandId: 'c1',
    usage: {
      inputTokens: 20_000,
      outputTokens: 4_000,
      cacheReadTokens: 160_000,
      costUsd: 0.48,
      context: { used: 84_000, size: 200_000 },
    },
  },
  {
    sessionId: 'sess-analytics-1',
    sequence: 2,
    generation: 'gen-1',
    at: '2026-12-07T00:00:10.000Z',
    type: 'tool.started',
    nativeId: 'sa-1',
    tool: { name: 'Subagent', title: 'Audit tests' },
  },
  {
    sessionId: 'sess-analytics-1',
    sequence: 3,
    generation: 'gen-1',
    at: '2026-12-07T00:00:13.000Z',
    type: 'tool.completed',
    nativeId: 'sa-1',
    tool: { name: 'Subagent', status: 'completed' },
  },
];

test('parseChatComposerInput recognizes /stats and /cost as local stats actions', () => {
  assert.deepEqual(parseChatComposerInput('/stats'), { kind: 'stats' });
  assert.deepEqual(parseChatComposerInput('/cost'), { kind: 'stats' });
  assert.deepEqual(parseChatComposerInput('  /STATS  '), { kind: 'stats' });
});

test('formatTuiAnalyticsHeaderSegments renders context, cache, cost, compaction, and subagent badges', () => {
  const contextFill = buildContextFillMetrics({
    usedTokens: 84_000,
    contextWindowTokens: 200_000,
    source: 'reported',
  });
  const analytics = deriveNativeSessionAnalytics({ session: sampleSession, events: sampleEvents });
  const segments = formatTuiAnalyticsHeaderSegments(
    contextFill ?? undefined,
    analytics,
    plainStyle,
  );
  assert.deepEqual(segments, ['42% ctx · 89% cache · $0.48 · 1 compact · 1 subagent']);

  const localAnalytics = deriveNativeSessionAnalytics({
    session: { ...sampleSession, contextCompactions: undefined },
    events: [
      {
        sessionId: 'sess-analytics-1',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-07T00:00:05.000Z',
        type: 'turn.usage',
        usage: { inputTokens: 8_000, outputTokens: 1_200, local: true },
      },
    ],
  });
  assert.deepEqual(formatTuiAnalyticsHeaderSegments(undefined, localAnalytics, plainStyle), [
    '$0.00 local',
  ]);
});

test('formatTuiStatsReport and resolveLocalNoticeAction print structured stats without RPC', () => {
  const cumulative = accumulateNativeSessionAnalytics(sampleEvents);
  const report = resolveLocalNoticeAction(
    { kind: 'stats' },
    'HELP',
    sampleSession,
    { events: [], analytics: cumulative },
    buildContextFillMetrics({
      usedTokens: 84_000,
      contextWindowTokens: 200_000,
      source: 'reported',
    }),
  );
  assert.ok(report);
  assert.match(report, /Stats \(pi\/claude-sonnet-4-6\)/);
  // Confirmed compaction postTokens (48k) supersedes older retained fill without observedAt.
  assert.match(report, /Context: 48k \/ 200k · 24% \(reported\)/);
  assert.match(report, /Cost: \$0\.48 \(Reported\) · Cache: 89% cache/);
  assert.match(report, /Tokens: Total 184k · Input 20k · Output 4k · Cache read 160k/);
  assert.match(report, /Compactions: 1 compaction · 102k tokens reclaimed/);
  assert.match(report, /Subagents: 1 subagent \(usage not reported by runner\)/);
  assert.match(report, /Audit tests \(completed · 3s\)/);

  // Empty session reports cleanly.
  const empty = formatTuiStatsReport({
    session: { ...sampleSession, contextCompactions: undefined },
    analytics: deriveNativeSessionAnalytics({
      session: { ...sampleSession, contextCompactions: undefined },
      events: [],
    }),
  });
  assert.match(empty, /no usage telemetry recorded yet/);

  // Header view model preserves cumulative analytics even when events were evicted.
  const headerVm = buildChatHeaderViewModel(sampleSession, [], {
    displayMode: 'standard',
    cumulativeAnalytics: cumulative,
  });
  assert.equal(headerVm.costLabel, '$0.48');
  assert.equal(headerVm.analytics?.totalTokens, 184_000);
});

test('formatTuiActiveSubagentsTray and header segments show live active subagent rows and inherited model', () => {
  const runningAnalytics = deriveNativeSessionAnalytics({
    session: { ...sampleSession, contextCompactions: undefined, state: 'idle' },
    events: [
      {
        sessionId: 'sess-analytics-1',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-07T00:00:10.000Z',
        type: 'subagent.started',
        nativeId: 'sa-live-1',
        subagent: {
          id: 'sa-live-1',
          label: 'Audit routes',
          agentType: 'self',
          model: 'inherit',
          modelInherited: true,
          currentActivity: 'Reading file',
          async: true,
        },
      },
    ],
  });
  assert.deepEqual(formatTuiAnalyticsHeaderSegments(undefined, runningAnalytics, plainStyle), [
    '1 subagent active',
  ]);
  const tray = formatTuiActiveSubagentsTray(
    runningAnalytics,
    'idle',
    Date.parse('2026-12-07T00:01:00.000Z'),
    plainStyle,
  );
  assert.match(tray, /● self: Audit routes · claude-sonnet-4-6\s+Reading file · 50s/);

  // Terminal control / ANSI sequences in runner-controlled subagent fields are stripped.
  const injectedAnalytics = deriveNativeSessionAnalytics({
    session: { ...sampleSession, contextCompactions: undefined, state: 'idle' },
    events: [
      {
        sessionId: 'sess-analytics-1',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-07T00:00:10.000Z',
        type: 'subagent.started',
        nativeId: 'sa-ansi-1',
        subagent: {
          id: 'sa-ansi-1',
          label: 'Audit\x1b[31mRed\x1b[0m\nLine2',
          agentType: '\x1b]0;pwn\x07self',
          model: 'model-\x1b[2Jclean',
          currentActivity: 'Running\x1b[1m command',
          async: true,
        },
      },
    ],
  });
  const cleanTray = formatTuiActiveSubagentsTray(
    injectedAnalytics,
    'idle',
    Date.parse('2026-12-07T00:00:25.000Z'),
    plainStyle,
  );
  assert.equal(cleanTray.includes('\x1b'), false);
  assert.match(cleanTray, /AuditRed/);
  const cleanStats = formatTuiStatsReport({
    session: { ...sampleSession, contextCompactions: undefined, state: 'idle' },
    analytics: injectedAnalytics,
  });
  assert.equal(cleanStats.includes('\x1b'), false);
});

const queuedSession: NativeSessionInfo = {
  ...sampleSession,
  state: 'running',
  capabilities: { ...sampleSession.capabilities, steer: true, steerAllQueued: true },
};

function queuedSource(texts: string[], session: NativeSessionInfo = queuedSession) {
  return {
    session,
    events: [],
    pendingRequests: [],
    commands: texts.map((text, index) => ({
      generation: 'gen-1',
      commandId: `q-${index + 1}`,
      state: 'pending' as const,
      submitted: false,
      accepted: false,
      queued: true,
      text,
    })),
  };
}

test('formatTuiQueuedFollowUpsTray renders nothing when empty, one row, and caps many with +N more', () => {
  const viewport = { rows: 32, columns: 60 };
  assert.equal(formatTuiQueuedFollowUpsTray(undefined, plainStyle, viewport), '');
  assert.equal(formatTuiQueuedFollowUpsTray(queuedSource([]), plainStyle, viewport), '');

  // Settled or other-generation receipts are not queued follow-ups.
  const settled = queuedSource(['Done already']);
  settled.commands[0] = { ...settled.commands[0]!, submitted: true };
  assert.equal(formatTuiQueuedFollowUpsTray(settled, plainStyle, viewport), '');

  const one = formatTuiQueuedFollowUpsTray(
    queuedSource([`Fix the flaky test ${'x'.repeat(80)}\nsecond line`]),
    plainStyle,
    viewport,
  ).split('\n');
  assert.deepEqual(one[0], '1 queued follow-up · /steer-queued to steer all');
  assert.equal(one.length, 2);
  assert.match(one[1]!, /^ {2}↳ Fix the flaky test x+…$/u);
  assert.ok(one[1]!.length <= viewport.columns - 2);
  assert.doesNotMatch(one[1]!, /second line/u);

  const many = formatTuiQueuedFollowUpsTray(
    queuedSource(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']),
    plainStyle,
    viewport,
  ).split('\n');
  assert.deepEqual(many, [
    '5 queued follow-ups · /steer-queued to steer all',
    '  ↳ Alpha',
    '  ↳ Bravo',
    '  ↳ Charlie',
    '  +2 more',
  ]);

  // Short panes keep the header and count; the steer hint drops when steer-all is unavailable.
  const short = formatTuiQueuedFollowUpsTray(
    queuedSource(['Alpha', 'Bravo'], { ...queuedSession, workerManaged: true }),
    plainStyle,
    { rows: 12, columns: 60 },
  );
  assert.equal(short, '2 queued follow-ups');
});

test('formatTuiQueuedFollowUpsTray keeps wide-character previews on one terminal row each', () => {
  const ideographs = '漢'.repeat(70);
  const tray = formatTuiQueuedFollowUpsTray(
    queuedSource([`${ideographs} one`, `${ideographs} two`, `${ideographs} three`, 'four']),
    plainStyle,
    { rows: 32, columns: 80 },
  );
  // The composer prompt Text pads one column each side, as in chat-pi-tui.ts.
  const rendered = new Text(tray, 1, 0).render(80);
  assert.equal(rendered.length, 5);
  for (const line of rendered) assert.ok(visibleWidth(line) <= 80, line);
  assert.match(stripTerminalSequences(rendered[1]!), /↳ 漢+…/u);
  assert.match(rendered[4]!, /\+1 more/u);
});

test('formatTuiQueuedFollowUpsTray keeps the row cap in a 28-column pane', () => {
  const long = (name: string) => `${name} follow-up with a long prompt that would wrap`;
  const tray = formatTuiQueuedFollowUpsTray(
    queuedSource([long('Alpha'), long('Bravo'), long('Charlie'), long('Delta')]),
    plainStyle,
    { rows: 32, columns: 28 },
  );
  const rendered = new Text(tray, 1, 0).render(28).map((line) => stripTerminalSequences(line));
  assert.equal(rendered.length, 5);
  for (const line of rendered) assert.ok(visibleWidth(line) <= 28, line);
  assert.match(rendered[1]!, /↳ Alpha follow-up.*…/u);
  assert.match(rendered[4]!, /\+1 more/u);
});

test('resolveTuiComposerPrompt stacks the subagent tray, the queued tray, then the prompt', () => {
  const analytics = deriveNativeSessionAnalytics({
    session: { ...queuedSession, state: 'running' },
    events: [
      {
        sessionId: 'sess-analytics-1',
        sequence: 1,
        generation: 'gen-1',
        at: '2026-12-07T00:00:01.000Z',
        type: 'subagent.started',
        nativeId: 'sa-queued-1',
        subagent: {
          id: 'sa-queued-1',
          label: 'Audit routes',
          agentType: 'self',
          currentActivity: 'Reading file',
          async: true,
        },
      },
    ],
  });
  const style = {
    ...plainStyle,
    boldCyan: (s: string) => s,
    boldYellow: (s: string) => s,
    boldGreen: (s: string) => s,
    magenta: (s: string) => s,
  };
  const base = {
    isRunningOrWaiting: true,
    stoppedCopilot: false,
    analytics,
    sessionState: 'running' as const,
    nowMs: Date.parse('2026-12-07T00:00:10.000Z'),
    viewport: { rows: 32, columns: 80 },
    style,
  };
  const withQueue = resolveTuiComposerPrompt({ ...base, queued: queuedSource(['Alpha']) });
  assert.equal(withQueue.promptLabel, 'steer/queue>');
  const lines = withQueue.text.split('\n');
  assert.match(lines[0]!, /Audit routes/u);
  assert.deepEqual(lines.slice(-3), [
    '1 queued follow-up · /steer-queued to steer all',
    '  ↳ Alpha',
    'steer/queue>',
  ]);

  // The tick recomposes from the bare label, so a resized pane reflows the queued tray.
  const five = queuedSource(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']);
  const compose = (rows: number) =>
    composeTuiComposerPromptWithSubagents(
      'steer/queue>',
      undefined,
      'running',
      base.nowMs,
      plainStyle,
      { rows, columns: 80 },
      five,
    );
  assert.match(compose(32), /↳ Charlie\n {2}\+2 more\nsteer\/queue>$/u);
  assert.match(compose(16), /\n {2}↳ Alpha\n {2}\+4 more\nsteer\/queue>$/u);
  // Short panes keep only the queued count line above the editor.
  const countOnly = '5 queued follow-ups · /steer-queued to steer all';
  assert.equal(compose(13), countOnly);
  assert.equal(compose(12), countOnly);

  const empty = resolveTuiComposerPrompt({ ...base, queued: queuedSource([]) });
  assert.equal(empty.promptLabel, 'steer/queue>');
  assert.equal(parseChatComposerInput('/steer-queued').kind, 'steer-queued');
});
