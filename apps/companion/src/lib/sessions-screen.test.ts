import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  TmuxWorkerNodeResult,
  TmuxWorkerWatchEntry,
} from '@farmslot/protocol';

import {
  buildCopilotCardModel,
  buildSessionListItems,
  filterStandaloneNativeSessions,
  nativeSessionRouteParams,
  nativeSessionStateTone,
  nativeSessionTitle,
  sessionsEmptyText,
  sessionTransportCounts,
} from './sessions-screen';
import { buildTmuxWorkerRows } from './tmux-workers';

function makeNativeSession(
  id: string,
  overrides: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    executionNodeId: 'macwork',
    runner: 'claude',
    model: 'sonnet',
    cwd: '/Users/dev/farmslot',
    state: 'idle',
    ...overrides,
  } as NativeSessionInfo;
}

function makeCopilotRuntime(overrides: Partial<CopilotRuntimeSession> = {}): CopilotRuntimeSession {
  return {
    runtimeId: 'copilot-1',
    status: 'running',
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    autostart: true,
    safetyTier: 'sandboxed',
    nativeSession: { sessionId: 'copilot-native', executionNodeId: 'local' },
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  } as CopilotRuntimeSession;
}

test('buildCopilotCardModel formats pinned Co-Pilot status, runner/model, and route', () => {
  const running = buildCopilotCardModel(makeCopilotRuntime(), true, false);
  assert.equal(running.title, 'Co-Pilot');
  assert.equal(running.statusLabel, 'running');
  assert.equal(running.statusTone, 'ok');
  assert.equal(running.modelLine, 'claude · opus · high');
  assert.equal(running.statusLine, 'Co-Pilot is running');
  assert.equal(running.active, true);
  assert.equal(running.pathname, '/(tabs)/copilot');

  const stopped = buildCopilotCardModel(
    makeCopilotRuntime({ status: 'stopped', nativeSession: undefined, effort: undefined }),
    true,
    false,
  );
  assert.equal(stopped.statusLabel, 'stopped');
  assert.equal(stopped.statusTone, 'muted');
  assert.equal(stopped.modelLine, 'claude · opus');
  assert.equal(stopped.active, false);

  const offline = buildCopilotCardModel(null, false, false);
  assert.equal(offline.statusLabel, 'offline');
  assert.equal(offline.statusLine, '');
  assert.equal(offline.modelLine, '');
});

test('filterStandaloneNativeSessions excludes workers and pinned Co-Pilot and applies machine filters', () => {
  const runtime = makeCopilotRuntime();
  const sessions = [
    makeNativeSession('s1', { executionNodeId: 'mini', runner: 'codex', model: 'gpt-5' }),
    makeNativeSession('copilot-native', { executionNodeId: 'local' }),
    makeNativeSession('worker-managed', { workerManaged: true }),
    makeNativeSession('s2', { executionNodeId: 'macwork', observedModel: 'claude-opus-4' }),
  ];

  const all = filterStandaloneNativeSessions(sessions, { projects: [], machines: [] }, runtime);
  assert.deepEqual(
    all.map((session) => session.id),
    ['s2', 's1'],
  );
  assert.equal(nativeSessionTitle(all[0]!), 'claude · claude-opus-4');
  assert.deepEqual(nativeSessionRouteParams(all[1]!), {
    sessionId: 's1',
    executionNodeId: 'mini',
  });
  assert.equal(nativeSessionStateTone('running'), 'ok');
  assert.equal(nativeSessionStateTone('waiting'), 'warn');
  assert.equal(nativeSessionStateTone('closed'), 'muted');

  const filtered = filterStandaloneNativeSessions(
    sessions,
    { projects: [], machines: ['mini'] },
    runtime,
  );
  assert.deepEqual(
    filtered.map((session) => session.id),
    ['s1'],
  );
});

test('buildSessionListItems switches cleanly between All, Native, and Tmux with pinned Co-Pilot card', () => {
  const copilotCard = buildCopilotCardModel(makeCopilotRuntime(), true, false);
  const nativeSessions = [makeNativeSession('native-1')];
  const nodes: TmuxWorkerNodeResult[] = [
    {
      nodeId: 'macwork',
      connected: true,
      ok: true,
      observedAt: 1,
      workers: [
        {
          ref: { nodeId: 'macwork', session: 'dev', target: '%1', window: '0', pane: '0' },
          status: { source: 'tmux', label: 'idle', stale: false },
          command: 'zsh',
        } as TmuxWorkerNodeResult['workers'][number],
      ],
    },
  ];
  const workerRows = buildTmuxWorkerRows(nodes);
  const watchEntries: TmuxWorkerWatchEntry[] = [];

  const allItems = buildSessionListItems({
    transportFilter: 'all',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    allItems.map((item) => item.type),
    ['copilot-pinned', 'native-header', 'native-session', 'header', 'worker'],
  );

  const nativeOnly = buildSessionListItems({
    transportFilter: 'native',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    nativeOnly.map((item) => item.type),
    ['copilot-pinned', 'native-header', 'native-session'],
  );

  const tmuxOnly = buildSessionListItems({
    transportFilter: 'tmux',
    copilotCard,
    nativeSessions,
    watchEntries,
    workerRows,
  });
  assert.deepEqual(
    tmuxOnly.map((item) => item.type),
    ['header', 'worker'],
  );

  assert.deepEqual(sessionTransportCounts({ copilotActive: true, nativeCount: 1, tmuxCount: 3 }), {
    all: 5,
    native: 2,
    tmux: 3,
  });
  assert.equal(
    sessionsEmptyText({
      connected: true,
      transportFilter: 'native',
      workerFilter: 'adhoc',
      totalNodeCount: 1,
      filteredNodeCount: 0,
    }),
    'No standalone native sessions reported.',
  );
});
