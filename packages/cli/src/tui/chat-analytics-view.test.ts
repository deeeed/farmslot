import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accumulateNativeSessionAnalytics,
  deriveNativeSessionAnalytics,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '@farmslot/protocol';
import { buildContextFillMetrics } from '@farmslot/protocol/client-cache';

import {
  formatTuiActiveSubagentsTray,
  formatTuiAnalyticsHeaderSegments,
  formatTuiStatsReport,
  resolveLocalNoticeAction,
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
