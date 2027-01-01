import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  CopilotRuntimeSession,
  NativeSessionInfo,
  TmuxWorkerListResult,
  TmuxWorkerNodeResult,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { PinnedNativeSessionPreference } from '../utils/pinned-slots.js';
import { navigationHash } from '../utils/url-state.js';

import {
  contentClassForRoute,
  indexNativeSessions,
  isPinnedNativeSessionVisible,
  nativeSessionIndexKey,
  pinnedWorkerReadError,
  resolvePinnedNativeSessionDisplay,
} from './app-shell-nav-model.js';

test('F414 shell expansion and width survive route navigation without carrying route selections', () => {
  assert.equal(
    navigationHash(
      '#terminal?view=new',
      '#runs?run=private-selection&panels=sidebar,monitor-details&sidebarWidth=320',
    ),
    '#terminal?view=new&panels=sidebar&sidebarWidth=320',
  );
  assert.equal(navigationHash('#fleet', '#runs'), '#fleet');
  assert.equal(
    navigationHash('#runs?panels=monitor-details', '#fleet?panels=sidebar'),
    '#runs?panels=monitor-details%2Csidebar',
  );
  assert.equal(
    navigationHash('#runs?panels=!sidebar', '#fleet?panels=sidebar'),
    '#runs?panels=%21sidebar',
  );
  assert.equal(
    navigationHash('#prs', '#home?panels=farmNav,setup'),
    '#prs?panels=farmNav',
    'the farm tabs stay shown on the next page',
  );
});

function state(
  nodes: TmuxWorkerNodeResult[],
  error?: ResourceQueryState<TmuxWorkerListResult>['error'],
): ResourceQueryState<TmuxWorkerListResult> {
  return { status: 'ready', error, data: { observedAt: 1, nodes, workers: [] } };
}

function node(connected: boolean): TmuxWorkerNodeResult {
  return {
    nodeId: 'fixture',
    connected,
    ok: false,
    observedAt: 1,
    workers: [],
    error: 'unavailable',
    summary: { panes: 0, active: 0, waiting: 0, idle: 0, stale: 0, unknown: 0 },
  };
}

test('F414 disconnected worker rows are quiet while genuine connected read failures remain visible', () => {
  assert.equal(pinnedWorkerReadError(state([node(false)])), '');
  assert.equal(pinnedWorkerReadError(state([node(true)])), 'fixture: unavailable');
  assert.equal(
    pinnedWorkerReadError(
      state([], { code: 'RESOURCE_SOURCE_UNAVAILABLE', message: 'Node offline is disconnected' }),
    ),
    '',
  );
  assert.equal(
    pinnedWorkerReadError(state([], { code: 'AUTH_FORBIDDEN', message: 'Denied' })),
    'Denied',
  );
});

test('Co-Pilot gets a height-bounded content box so its conversation scrolls instead of being clipped', () => {
  assert.equal(contentClassForRoute('copilot'), 'fa-content fa-content--stacked');
  assert.equal(contentClassForRoute('native'), 'fa-content fa-content--stacked');
  assert.equal(contentClassForRoute('runs'), 'fa-content');
});

test('pinned native session sidebar visibility respects machine filters without hiding local pins unexpectedly', () => {
  const localPin = { executionNodeId: 'local' };
  const miniPin = { executionNodeId: 'mini' };

  // No machine filter: always visible, even if project filters are set.
  assert.equal(
    isPinnedNativeSessionVisible(
      localPin,
      { projects: ['metamask-mobile-farm'], machines: [] },
      'macwork',
    ),
    true,
  );
  assert.equal(
    isPinnedNativeSessionVisible(
      miniPin,
      { projects: ['metamask-mobile-farm'], machines: [] },
      'macwork',
    ),
    true,
  );

  // Machine filter matches local gateway machine for `local` pins and exact node id for remote pins.
  assert.equal(
    isPinnedNativeSessionVisible(localPin, { projects: [], machines: ['macwork'] }, 'macwork'),
    true,
  );
  assert.equal(
    isPinnedNativeSessionVisible(miniPin, { projects: [], machines: ['macwork'] }, 'macwork'),
    false,
  );
  assert.equal(
    isPinnedNativeSessionVisible(miniPin, { projects: [], machines: ['mini'] }, 'macwork'),
    true,
  );
  assert.equal(
    isPinnedNativeSessionVisible(localPin, { projects: [], machines: ['local'] }, undefined),
    true,
  );
});

test('pinned native session sidebar display resolves live status, Co-Pilot route, and offline fallback', () => {
  const now = '2026-12-02T00:00:00.000Z';
  const liveSession = {
    id: 'sess-live-1234',
    executionNodeId: 'mini',
    runner: 'codex',
    model: 'gpt-5',
    observedModel: 'gpt-5.2',
    cwd: '/Users/arthur/dev/farmslot',
    state: 'running',
  } as NativeSessionInfo;
  const copilotNative = {
    id: 'sess-cp-9999',
    executionNodeId: 'local',
    runner: 'claude',
    model: 'opus',
    cwd: '/Users/arthur/dev/farmslot',
    state: 'waiting',
    pendingRequestSince: now,
  } as NativeSessionInfo;
  const submittingNative = {
    id: 'sess-sub-1111',
    executionNodeId: 'mini',
    runner: 'codex',
    model: 'gpt-6.3',
    cwd: '/Users/arthur/dev/farmslot',
    state: 'waiting',
    queuedCount: 1,
  } as NativeSessionInfo;
  const queuedIdleNative = {
    id: 'sess-q-2222',
    executionNodeId: 'mini',
    runner: 'codex',
    model: 'gpt-6.3',
    cwd: '/Users/arthur/dev/farmslot',
    state: 'idle',
    queuedCount: 2,
  } as NativeSessionInfo;
  const copilotRuntime = {
    status: 'running',
    runner: 'claude',
    model: 'opus',
    nativeSession: { sessionId: 'sess-cp-9999', executionNodeId: 'local' },
  } as CopilotRuntimeSession;

  const indexedSessions = indexNativeSessions([liveSession, copilotNative]);
  assert.equal(indexedSessions.get(nativeSessionIndexKey('mini', 'sess-live-1234')), liveSession);
  assert.equal(indexedSessions.get(nativeSessionIndexKey('local', 'sess-cp-9999')), copilotNative);

  const standalonePin: PinnedNativeSessionPreference = {
    nativeSessionId: 'sess-live-1234',
    executionNodeId: 'mini',
    createdAt: now,
    updatedAt: now,
  };
  const standalone = resolvePinnedNativeSessionDisplay(standalonePin, {
    nativeSessions: indexedSessions,
    copilotSession: copilotRuntime,
    route: 'native',
    nativeSessionParam: 'sess-live-1234',
    nativeNodeParam: 'mini',
  });
  assert.equal(standalone.displayLabel, 'codex · farmslot');
  assert.equal(standalone.badge, 'Chat');
  assert.equal(standalone.statusLabel, 'running');
  assert.equal(standalone.href, '#native?sessionId=sess-live-1234&executionNodeId=mini');
  assert.equal(standalone.selected, true);
  assert.equal(standalone.needsAttention, false);

  const copilotPin: PinnedNativeSessionPreference = {
    nativeSessionId: 'sess-cp-9999',
    executionNodeId: 'local',
    label: 'Co-Pilot',
    createdAt: now,
    updatedAt: now,
  };
  const copilot = resolvePinnedNativeSessionDisplay(copilotPin, {
    nativeSessions: [liveSession, copilotNative],
    copilotSession: copilotRuntime,
    route: 'copilot',
    nativeSessionParam: '',
    nativeNodeParam: '',
  });
  assert.equal(copilot.displayLabel, 'Co-Pilot');
  assert.equal(copilot.badge, 'Co-Pilot');
  assert.equal(copilot.href, '#copilot');
  assert.equal(copilot.statusLabel, 'waiting');
  assert.equal(copilot.needsAttention, true);
  assert.equal(copilot.selected, true);

  // Transient `waiting` during submission or `idle` with queued input must not raise attention.
  const submittingDisplay = resolvePinnedNativeSessionDisplay(
    { nativeSessionId: 'sess-sub-1111', executionNodeId: 'mini', createdAt: now, updatedAt: now },
    {
      nativeSessions: [submittingNative, queuedIdleNative],
      copilotSession: null,
      route: 'fleet',
      nativeSessionParam: '',
      nativeNodeParam: '',
    },
  );
  assert.equal(submittingDisplay.statusLabel, 'running');
  assert.equal(submittingDisplay.needsAttention, false);

  const queuedDisplay = resolvePinnedNativeSessionDisplay(
    { nativeSessionId: 'sess-q-2222', executionNodeId: 'mini', createdAt: now, updatedAt: now },
    {
      nativeSessions: [submittingNative, queuedIdleNative],
      copilotSession: null,
      route: 'fleet',
      nativeSessionParam: '',
      nativeNodeParam: '',
    },
  );
  assert.equal(queuedDisplay.statusLabel, 'queued');
  assert.equal(queuedDisplay.needsAttention, false);

  // Offline / missing from inventory degrades gracefully.
  const offlinePin: PinnedNativeSessionPreference = {
    nativeSessionId: 'sess-gone-abcd',
    executionNodeId: 'macpro',
    label: 'claude · archive',
    createdAt: now,
    updatedAt: now,
  };
  const offline = resolvePinnedNativeSessionDisplay(offlinePin, {
    nativeSessions: [liveSession],
    copilotSession: null,
    route: 'fleet',
    nativeSessionParam: '',
    nativeNodeParam: '',
  });
  assert.equal(offline.displayLabel, 'claude · archive');
  assert.equal(offline.statusLabel, 'offline');
  assert.equal(offline.summary, 'Offline or closed session');
  assert.equal(offline.href, '#native?sessionId=sess-gone-abcd&executionNodeId=macpro');
  assert.equal(offline.selected, false);
});
