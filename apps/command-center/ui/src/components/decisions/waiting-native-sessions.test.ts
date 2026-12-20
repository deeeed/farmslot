import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionInfo } from '@farmslot/protocol';

import 'lit';

import { installFakeGateway } from '../../testing/fake-gateway.js';
import { litText } from '../../testing/lit-text.js';
import { indexNativeSessions } from '../app-shell-nav-model.js';

import type { SidebarWaitingHost } from './waiting-native-sessions.js';

const COPILOT_ID = 'cccccccc-0000-4000-8000-000000000001';
const CAPS = {
  modes: ['default', 'plan'] as Array<'default' | 'plan'>,
  streaming: true,
  tools: true,
  approvals: true,
  questions: true,
  interrupt: true,
  resume: true,
};

const makeSession = (overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo => ({
  id: '22222222-2222-4222-8222-222222222222',
  generation: 'gen-1',
  hostPid: 100,
  runner: 'scripted',
  nativeSessionId: 'ns-1',
  ownerPrincipalId: 'owner-a',
  executionNodeId: 'local',
  accountContextId: 'native-local:owner-a',
  cwd: '/workspace/app',
  executable: 'scripted',
  version: '1.0.0',
  mode: 'default',
  accountMode: 'native',
  state: 'idle',
  capabilities: CAPS,
  ...overrides,
});

const makeSidebarHost = (
  sessions: readonly NativeSessionInfo[],
  pinnedIds: string[] = [],
): SidebarWaitingHost => ({
  fleetSlots: [],
  globalFilters: { projects: [], machines: [] },
  pinnedSlots: pinnedIds.map((nativeSessionId) => ({
    nativeSessionId,
    executionNodeId: 'local',
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
  })),
  pinnedNativeSessionsByKey: indexNativeSessions(sessions),
  pinnedCopilotSession: { nativeSession: { sessionId: COPILOT_ID, executionNodeId: 'local' } },
  _sidebarExpanded: true,
});

test('Command Center Inbox renders waiting standalone native sessions, excludes Co-Pilot, and clears when resolved', async (t) => {
  installFakeGateway(t);
  const { filterWaitingNativeSessions } = await import('./waiting-native-sessions.js');
  const { buildNeedsYouQueue } = await import('./needs-you-model.js');
  const { renderNeedsYouEmpty, renderNeedsYouRow } = await import('./needs-you-renderers.js');
  const rows = (waitingSessions: NativeSessionInfo[]) =>
    buildNeedsYouQueue({
      decisions: [],
      waitingSessions,
      activeRuns: [],
      filters: { projects: [], machines: [] },
      slots: [],
    }).urgent.flatMap((item) =>
      item.kind === 'decision' ? [] : [renderNeedsYouRow(item, { active: false, nowMs: 0 })],
    );
  const waitingChild = makeSession({
    name: 'worker-w2',
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
  });
  const copilotWaiting = makeSession({
    id: COPILOT_ID,
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
  });
  const workerManaged = makeSession({
    id: '33333333-3333-4333-8333-333333333333',
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
    workerManaged: true,
  });
  // Transient state === 'waiting' during ordinary send without pendingRequestSince must not match.
  const transientSend = makeSession({
    id: '55555555-5555-4555-8555-555555555555',
    name: 'just-sending',
    state: 'waiting',
  });

  const filtered = filterWaitingNativeSessions(
    [waitingChild, copilotWaiting, workerManaged, transientSend],
    [],
    undefined,
    {
      sessionId: COPILOT_ID,
      executionNodeId: 'local',
    },
  );
  assert.deepEqual(
    filtered.map((s) => s.id),
    [waitingChild.id],
  );
  const rendered = litText(rows(filtered));
  assert.match(rendered, /worker-w2.*Waiting for your approval or answer.*Open chat/su);
  assert.match(rendered, /#native\?sessionId=22222222-2222-4222-8222-222222222222/u);

  const resolved = filterWaitingNativeSessions(
    [makeSession({ name: 'worker-w2', state: 'running' })],
    [],
    undefined,
    {
      sessionId: COPILOT_ID,
      executionNodeId: 'local',
    },
  );
  assert.equal(resolved.length, 0);
  assert.equal(rows(resolved).length, 0);
  const empty = { hydrating: false, missingDecision: false, filter: 'all_urgent' } as const;
  assert.match(litText(renderNeedsYouEmpty({ ...empty, filtered: false })), /Nothing needs you/);
  assert.match(
    litText(renderNeedsYouEmpty({ ...empty, filtered: true })),
    /matches the project and machine filters/,
    'filters that hide something never read as all clear',
  );
});

test('Command Center sidebar shows unpinned waiting chats and badge count, and clears when waiting clears', async (t) => {
  installFakeGateway(t);
  const { loadSidebarWaitingModule } = await import('../app-shell/sidebar-renderers.js');
  const { renderSidebarWaitingBadge, renderUnpinnedWaitingNav, selectSidebarWaitingSessions } =
    await loadSidebarWaitingModule();
  const unpinned = makeSession({
    name: 'unpinned-worker',
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
  });
  const pinned = makeSession({
    id: '44444444-4444-4444-8444-444444444444',
    name: 'pinned-worker',
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
  });
  const copilotWaiting = makeSession({
    id: COPILOT_ID,
    state: 'waiting',
    pendingRequestSince: '2026-12-17T00:01:00Z',
  });
  const host = makeSidebarHost([unpinned, pinned, copilotWaiting], [pinned.id]);

  const selected = selectSidebarWaitingSessions(host);
  assert.equal(selected.all.length, 2);
  assert.deepEqual(
    selected.unpinned.map((s) => s.id),
    [unpinned.id],
  );
  assert.match(
    litText(renderSidebarWaitingBadge(host, 'terminal')),
    /sidebar-waiting-sessions-badge.*>2</su,
  );
  assert.match(
    litText(renderUnpinnedWaitingNav(host)),
    /sidebar-unpinned-waiting.*Waiting chats.*unpinned-worker/su,
  );

  const clearedHost = makeSidebarHost(
    [
      makeSession({ name: 'unpinned-worker', state: 'idle' }),
      makeSession({ id: pinned.id, name: 'pinned-worker', state: 'running' }),
      copilotWaiting,
    ],
    [pinned.id],
  );
  assert.equal(litText(renderSidebarWaitingBadge(clearedHost, 'terminal')), '');
  assert.equal(litText(renderUnpinnedWaitingNav(clearedHost)), '');
});
