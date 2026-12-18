import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ShellRoute } from '../app-shell-nav-model.js';

import { routeShowsGlobalFilters, shellActivityForHost } from './activity-bar.js';

test('filter picker shows on filter-scoped routes and stays hidden elsewhere while idle', () => {
  const picker: ShellRoute[] = ['fleet', 'runs', 'prs', 'plan', 'evals', 'decisions', 'devices'];
  const idleHidden: ShellRoute[] = ['native', 'drops', 'config', 'doctor', 'terminal', 'copilot'];
  for (const route of picker) assert.equal(routeShowsGlobalFilters(route, false), true, route);
  for (const route of idleHidden) assert.equal(routeShowsGlobalFilters(route, false), false, route);
});

test('active filters stay visible and clearable on every route that can be filtered', () => {
  for (const route of ['native', 'drops', 'config', 'terminal', 'decisions'] as const) {
    assert.equal(routeShowsGlobalFilters(route, true), true, route);
  }
  assert.equal(routeShowsGlobalFilters('onboarding', true), false);
});

test('Needs you counts waiting chats in the same machine scope as the Inbox', () => {
  const waiting = (id: string, executionNodeId: string) => ({
    id,
    executionNodeId,
    state: 'waiting' as const,
    pendingRequestSince: '2026-12-18T10:00:00Z',
  });
  const sessions = [waiting('a', 'mac-1'), waiting('b', 'mac-2'), waiting('c', 'local')];
  const host = (machines: string[]) => ({
    pinnedNativeSessionsByKey: new Map(sessions.map((s) => [`${s.executionNodeId}:${s.id}`, s])),
    pinnedCopilotSession: null,
    globalFilters: { projects: [], machines },
    fleetSlots: [
      {
        machine: 'mac-1',
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-', cdp: '-' },
      },
    ],
    decisionCount: 2,
  });
  assert.equal(shellActivityForHost(host([]), []).needsYou, 5);
  // `local` resolves to the gateway's own machine (mac-1), like the Inbox does.
  const scoped = shellActivityForHost(host(['mac-1']), [{ status: 'blocked' }]);
  assert.deepEqual([scoped.sessionsWaiting, scoped.needsYou, scoped.runsGated], [2, 4, 1]);
});
