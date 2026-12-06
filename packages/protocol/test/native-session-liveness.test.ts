import assert from 'node:assert/strict';
import test from 'node:test';

import { reduceNativeConversation } from '../src/client-cache/native-conversation.js';
import {
  deriveNativeSessionLiveness,
  formatRelativeLivenessAge,
  NATIVE_LIVENESS_LIVE_MAX_MS,
  NATIVE_LIVENESS_QUIET_MAX_MS,
  NATIVE_LIVENESS_TOOL_MAX_MS,
  type NativeConversationCursor,
  type NativeSessionEvent,
  type NativeSessionInfo,
} from '../src/index.js';

const BASE_MS = Date.parse('2026-12-06T20:00:00.000Z');

function isoAt(offsetMs: number): string {
  return new Date(BASE_MS + offsetMs).toISOString();
}

function makeEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  offsetMs: number,
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-liveness',
    sequence,
    generation: 'gen-1',
    at: isoAt(offsetMs),
    type,
    ...extra,
  };
}

function makeSession(state: NativeSessionInfo['state'] = 'running'): NativeSessionInfo {
  return {
    id: 'sess-liveness',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'native-sess-liveness',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/dev/farmslot',
    executable: '/usr/local/bin/claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    state,
  };
}

function cursorAt(sequence: number): NativeConversationCursor {
  return {
    sessionId: 'sess-liveness',
    executionNodeId: 'local',
    hostGeneration: 'host-1',
    generation: 'gen-1',
    sequence,
  };
}

test('formatRelativeLivenessAge covers just now, seconds, minutes, hours, days, and clamps negatives', () => {
  assert.equal(formatRelativeLivenessAge(-5_000), 'just now');
  assert.equal(formatRelativeLivenessAge(0), 'just now');
  assert.equal(formatRelativeLivenessAge(9_999), 'just now');
  assert.equal(formatRelativeLivenessAge(10_000), '10s ago');
  assert.equal(formatRelativeLivenessAge(12_400), '12s ago');
  assert.equal(formatRelativeLivenessAge(59_999), '59s ago');
  assert.equal(formatRelativeLivenessAge(60_000), '1m ago');
  assert.equal(formatRelativeLivenessAge(4 * 60_000), '4m ago');
  assert.equal(formatRelativeLivenessAge(2 * 3_600_000), '2h ago');
  assert.equal(formatRelativeLivenessAge(26 * 3_600_000), '1d ago');
  assert.equal(formatRelativeLivenessAge(Number.NaN), 'just now');
});

test('deriveNativeSessionLiveness returns null when no valid timestamp exists', () => {
  assert.equal(deriveNativeSessionLiveness({ state: 'running', events: [] }), null);
  assert.equal(
    deriveNativeSessionLiveness({
      state: 'running',
      events: [makeEvent(1, 'text.delta', 0, { at: 'not-a-date' })],
      lastEventAt: 'still-invalid',
      nowMs: BASE_MS,
    }),
    null,
  );
  assert.equal(deriveNativeSessionLiveness({ state: 'idle', lastEventAt: '   ' }), null);
});

test('deriveNativeSessionLiveness classifies live active sessions and clamps negative clock skew', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(1, 'turn.started', 0),
    makeEvent(2, 'tool.completed', 10_000, {
      nativeId: 'call-1',
      tool: { name: 'bash' },
    }),
  ];

  // Clock skew: nowMs earlier than last event timestamp -> clamped to 0 ("just now").
  const skewed = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 5_000,
  });
  assert.deepEqual(skewed, {
    tone: 'live',
    label: 'Live · just now',
    detail: 'Last event: tool.completed (bash) just now',
    lastEventAt: isoAt(10_000),
    ageMs: 0,
  });

  // 12 seconds after last event -> live with exact detail.
  const recent = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 22_000,
  });
  assert.deepEqual(recent, {
    tone: 'live',
    label: 'Live · 12s ago',
    detail: 'Last event: tool.completed (bash) 12s ago',
    lastEventAt: isoAt(10_000),
    ageMs: 12_000,
  });

  // Still live just below 2 minutes for starting state.
  const almostTwoMin = deriveNativeSessionLiveness({
    state: 'starting',
    events,
    nowMs: BASE_MS + 10_000 + NATIVE_LIVENESS_LIVE_MAX_MS - 1,
  });
  assert.equal(almostTwoMin?.tone, 'live');
  assert.equal(almostTwoMin?.label, 'Live · 1m ago');
});

test('deriveNativeSessionLiveness tracks in-flight tools for tool tone and transitions to stale at 15m', () => {
  const events: NativeSessionEvent[] = [
    makeEvent(1, 'turn.started', 0),
    makeEvent(2, 'tool.started', 1_000, {
      nativeId: 'call-bash',
      tool: { name: 'bash' },
    }),
  ];

  // 4m after tool.started -> tool tone with tool name.
  const runningTool = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 1_000 + 4 * 60_000,
  });
  assert.deepEqual(runningTool, {
    tone: 'tool',
    label: 'Running bash · 4m ago',
    detail: 'Running bash · last event: tool.started (bash) 4m ago',
    lastEventAt: isoAt(1_000),
    ageMs: 4 * 60_000,
    activeToolName: 'bash',
  });

  // 14m59s after tool.started -> still tool tone.
  const almostStaleTool = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 1_000 + NATIVE_LIVENESS_TOOL_MAX_MS - 1,
  });
  assert.equal(almostStaleTool?.tone, 'tool');
  assert.equal(almostStaleTool?.activeToolName, 'bash');

  // 15m after tool.started -> stale even with tool in-flight.
  const staleTool = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 1_000 + NATIVE_LIVENESS_TOOL_MAX_MS,
  });
  assert.equal(staleTool?.tone, 'stale');
  assert.equal(staleTool?.label, 'Stale? · 15m ago');
  assert.equal(staleTool?.activeToolName, 'bash');
  assert.match(staleTool?.detail ?? '', /Tool bash may be stalled/);

  // Unnamed tool falls back to "Running tool".
  const unnamed = deriveNativeSessionLiveness({
    state: 'running',
    events: [makeEvent(1, 'tool.started', 0, { nativeId: 'call-unnamed' })],
    nowMs: BASE_MS + 3 * 60_000,
  });
  assert.equal(unnamed?.tone, 'tool');
  assert.equal(unnamed?.label, 'Running tool · 3m ago');
  assert.equal(unnamed?.activeToolName, undefined);
});

test('deriveNativeSessionLiveness clears in-flight tools on tool.completed, turn.completed, session.closed, and error', () => {
  // 1. Cleared by turn.completed (even when tool.completed was missed).
  const afterTurnEnd = deriveNativeSessionLiveness({
    state: 'running',
    events: [
      makeEvent(1, 'tool.started', 0, { nativeId: 'call-1', tool: { name: 'bash' } }),
      makeEvent(2, 'turn.completed', 1_000),
    ],
    nowMs: BASE_MS + 1_000 + 4 * 60_000,
  });
  assert.equal(afterTurnEnd?.tone, 'quiet');
  assert.equal(afterTurnEnd?.label, 'Quiet · 4m ago');
  assert.equal(afterTurnEnd?.activeToolName, undefined);

  // 2. Cleared by session.closed and error.
  for (const terminalType of ['session.closed', 'error'] as const) {
    const afterTerminal = deriveNativeSessionLiveness({
      state: 'running',
      events: [
        makeEvent(1, 'tool.started', 0, { nativeId: 'call-2', tool: { name: 'bash' } }),
        makeEvent(2, terminalType, 1_000),
      ],
      nowMs: BASE_MS + 1_000 + 4 * 60_000,
    });
    assert.equal(afterTerminal?.tone, 'quiet');
    assert.equal(afterTerminal?.activeToolName, undefined);
  }

  // 3. Cleared by matching data.toolCallId while keeping a second concurrent tool open.
  const concurrent = deriveNativeSessionLiveness({
    state: 'running',
    events: [
      makeEvent(1, 'tool.started', 0, { data: { toolCallId: 'tc-1' }, tool: { name: 'grep' } }),
      makeEvent(2, 'tool.started', 500, {
        data: { toolCallId: 'tc-2' },
        tool: { name: 'vitest' },
      }),
      makeEvent(3, 'tool.completed', 1_000, {
        data: { toolCallId: 'tc-1' },
        tool: { name: 'grep' },
      }),
    ],
    nowMs: BASE_MS + 1_000 + 3 * 60_000,
  });
  assert.equal(concurrent?.tone, 'tool');
  assert.equal(concurrent?.label, 'Running vitest · 3m ago');
  assert.equal(concurrent?.activeToolName, 'vitest');

  // 4. An unidentified tool.completed does NOT clear an explicit-ID tool in flight.
  const unmatchedCompleted = deriveNativeSessionLiveness({
    state: 'running',
    events: [
      makeEvent(1, 'tool.started', 0, { nativeId: 'call-live', tool: { name: 'bash' } }),
      makeEvent(2, 'tool.completed', 1_000, { tool: { name: 'read' } }),
    ],
    nowMs: BASE_MS + 1_000 + 3 * 60_000,
  });
  assert.equal(unmatchedCompleted?.tone, 'tool');
  assert.equal(unmatchedCompleted?.activeToolName, 'bash');
});

test('deriveNativeSessionLiveness transitions quiet -> stale at 8m when no tool is in-flight', () => {
  const events: NativeSessionEvent[] = [makeEvent(1, 'text.delta', 0, { text: 'thinking...' })];

  const quiet = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + 4 * 60_000,
  });
  assert.equal(quiet?.tone, 'quiet');
  assert.equal(quiet?.label, 'Quiet · 4m ago');

  const almostStale = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + NATIVE_LIVENESS_QUIET_MAX_MS - 1,
  });
  assert.equal(almostStale?.tone, 'quiet');

  const stale = deriveNativeSessionLiveness({
    state: 'running',
    events,
    nowMs: BASE_MS + NATIVE_LIVENESS_QUIET_MAX_MS,
  });
  assert.equal(stale?.tone, 'stale');
  assert.equal(stale?.label, 'Stale? · 8m ago');
  assert.match(stale?.detail ?? '', /Session may be stalled/);
});

test('deriveNativeSessionLiveness classifies waiting, closing, and idle/closed/failed states', () => {
  const approvalEvent = makeEvent(1, 'approval.requested', 0);

  const waiting = deriveNativeSessionLiveness({
    state: 'waiting',
    events: [approvalEvent],
    nowMs: BASE_MS + 5 * 60_000,
  });
  assert.equal(waiting?.tone, 'quiet');
  assert.equal(waiting?.label, 'Waiting · 5m ago');
  assert.equal(waiting?.detail, 'Waiting for input · last event: approval.requested 5m ago');

  for (const settledState of ['closing', 'idle', 'closed', 'failed', undefined] as const) {
    const idle = deriveNativeSessionLiveness({
      state: settledState,
      events: [makeEvent(1, 'turn.completed', 0)],
      nowMs: BASE_MS + 5 * 60_000,
    });
    assert.equal(idle?.tone, 'idle');
    assert.equal(idle?.label, 'Last · 5m ago');
    assert.equal(idle?.detail, 'Last activity 5m ago (turn.completed)');
  }
});

test('deriveNativeSessionLiveness prefers newer lastEventAt and skips invalid trailing event timestamps', () => {
  const fromFallback = deriveNativeSessionLiveness({
    state: 'running',
    events: [],
    lastEventAt: isoAt(0),
    nowMs: BASE_MS + 12 * 60_000,
  });
  assert.deepEqual(fromFallback, {
    tone: 'stale',
    label: 'Stale? · 12m ago',
    detail: 'Session may be stalled · last activity 12m ago',
    lastEventAt: isoAt(0),
    ageMs: 12 * 60_000,
  });

  const skipsInvalidTail = deriveNativeSessionLiveness({
    state: 'idle',
    events: [
      makeEvent(1, 'text.delta', 0),
      makeEvent(2, 'turn.completed', 1_000, { at: 'bad-timestamp' }),
    ],
    nowMs: BASE_MS + 30_000,
  });
  assert.equal(skipsInvalidTail?.tone, 'idle');
  assert.equal(skipsInvalidTail?.label, 'Last · 30s ago');
  assert.equal(skipsInvalidTail?.lastEventAt, isoAt(0));
  assert.equal(skipsInvalidTail?.detail, 'Last activity 30s ago (text.delta)');
});

test('reduceNativeConversation advances lastEventAt across merged text.delta and folded tool.output.delta streams', () => {
  const session = makeSession('running');
  let snapshot = reduceNativeConversation(undefined, {
    kind: 'reset',
    cursor: cursorAt(2),
    snapshot: {
      session,
      events: [
        makeEvent(1, 'turn.started', 0, { commandId: 'cmd-1' }),
        makeEvent(2, 'text.delta', 1_000, { commandId: 'cmd-1', text: 'Part 1 ' }),
      ],
      cursor: 2,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      historyBefore: 0,
      truncated: false,
    },
  });

  // Stream a second text.delta 5 minutes later; reducer merges into seq 2 (whose event.at stays +1s),
  // but snapshot.lastEventAt advances to +5m so the session remains Live instead of Quiet/Stale.
  snapshot = reduceNativeConversation(snapshot, {
    kind: 'delta',
    cursor: cursorAt(3),
    page: {
      cursor: 3,
      events: [makeEvent(3, 'text.delta', 5 * 60_000, { commandId: 'cmd-1', text: 'Part 2' })],
    },
  });
  assert.equal(snapshot.events.at(-1)?.at, isoAt(1_000));
  assert.equal(snapshot.lastEventAt, isoAt(5 * 60_000));

  const streamingLive = deriveNativeSessionLiveness({
    state: snapshot.session.state,
    events: snapshot.events,
    lastEventAt: snapshot.lastEventAt,
    nowMs: BASE_MS + 5 * 60_000 + 8_000,
  });
  assert.equal(streamingLive?.tone, 'live');
  assert.equal(streamingLive?.label, 'Live · just now');
  assert.equal(streamingLive?.detail, 'Last event: text.delta just now');

  // Start a bash tool at +5m10s and stream tool.output.delta 16 minutes later (+21m10s).
  snapshot = reduceNativeConversation(snapshot, {
    kind: 'delta',
    cursor: cursorAt(4),
    page: {
      cursor: 4,
      events: [
        makeEvent(4, 'tool.started', 5 * 60_000 + 10_000, {
          commandId: 'cmd-1',
          nativeId: 'call-long-bash',
          tool: { name: 'bash', status: 'in_progress' },
        }),
      ],
    },
  });
  snapshot = reduceNativeConversation(snapshot, {
    kind: 'delta',
    cursor: cursorAt(5),
    page: {
      cursor: 5,
      events: [
        makeEvent(5, 'tool.output.delta', 21 * 60_000 + 10_000, {
          commandId: 'cmd-1',
          nativeId: 'call-long-bash',
          chunk: 'still building...\n',
        }),
      ],
    },
  });
  assert.equal(snapshot.lastEventAt, isoAt(21 * 60_000 + 10_000));

  const toolStreamingLive = deriveNativeSessionLiveness({
    state: snapshot.session.state,
    events: snapshot.events,
    lastEventAt: snapshot.lastEventAt,
    nowMs: BASE_MS + 21 * 60_000 + 25_000,
  });
  assert.equal(toolStreamingLive?.tone, 'live');
  assert.equal(toolStreamingLive?.label, 'Live · 15s ago');
  assert.equal(toolStreamingLive?.detail, 'Last event: tool.started (bash) 15s ago');

  // Once the tool goes silent for 4m after its last output chunk, it transitions to tool tone.
  const toolQuiet = deriveNativeSessionLiveness({
    state: snapshot.session.state,
    events: snapshot.events,
    lastEventAt: snapshot.lastEventAt,
    nowMs: BASE_MS + 25 * 60_000 + 10_000,
  });
  assert.equal(toolQuiet?.tone, 'tool');
  assert.equal(toolQuiet?.label, 'Running bash · 4m ago');
});
