import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { NativeSessionInfo, PendingDecision, RunListRow } from '@farmslot/protocol';

import type { ShellRoute } from '../app-shell-nav-model.js';

import {
  routeShowsGlobalFilters,
  shellActivityForHost,
  shellNeedsYouCount,
} from './activity-bar.js';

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

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();

function waiting(id: string, executionNodeId: string, minute = 0) {
  return {
    id,
    executionNodeId,
    cwd: '/work/shop',
    state: 'waiting',
    name: `chat ${id}`,
    pendingRequestSince: at(minute),
  } as NativeSessionInfo;
}

function decision(id: string, type: PendingDecision['type'], runId?: string): PendingDecision {
  return {
    id,
    type,
    slotId: null,
    title: id,
    description: '',
    context: {},
    actions: [],
    createdAt: at(1),
    ...(runId ? { runMeta: { runId, flowType: 'dev', ticketOrPr: 'DEMO-1' } } : {}),
  };
}

function run(id: string, status: RunListRow['status'], decisions: PendingDecision[] = []) {
  return {
    id,
    familyId: id,
    lane: 'production',
    flowType: 'dev',
    status,
    branch: `feat/${id}`,
    taskFile: null,
    createdAt: at(0),
    updatedAt: at(0),
    project: 'shop',
    ticketOrPr: 'DEMO-1',
    summary: `Run ${id}`,
    slotId: null,
    steps: [],
    decisions,
    metrics: { nudgeCount: 0, model: 'sonnet', runner: 'claude' },
  } as RunListRow;
}

function shellHost(machines: string[], sessions: NativeSessionInfo[]) {
  return {
    pinnedNativeSessionsByKey: new Map(sessions.map((s) => [`${s.executionNodeId}:${s.id}`, s])),
    pinnedCopilotSession: null,
    globalFilters: { projects: [], machines },
    fleetSlots: [
      {
        slot: 'slot-1',
        machine: 'mac-1',
        project: 'shop',
        health: { ssh: 'LOCAL', device: '-', devserver: 'OK', fixtures: '-', cdp: '-' },
      },
    ],
  };
}

test('Needs You counts waiting chats in the same machine scope as the queue', () => {
  const sessions = [waiting('a', 'mac-1'), waiting('b', 'mac-2'), waiting('c', 'local')];
  assert.equal(shellNeedsYouCount(shellHost([], sessions), [], []), 3);
  // `local` resolves to the gateway's own machine (mac-1), like the queue does.
  assert.equal(shellNeedsYouCount(shellHost(['mac-1'], sessions), [], []), 2);
});

test('Needs You counts urgent decisions and gated runs once each, never background reviews', () => {
  const gate = decision('gate', 'engine_human_gate', 'r1');
  const decisions = [gate, decision('retro', 'retrospective')];
  const activeRuns = [run('r1', 'human-gating', [gate]), run('r2', 'human-gating')];
  // One chat, the gate (its run r1 is not counted again), and gated run r2: 3, not the 2 open
  // decisions the old pending-decisions count showed.
  const host = shellHost([], [waiting('a', 'mac-1')]);
  assert.equal(shellNeedsYouCount(host, decisions, activeRuns), 3);
});

test('the activity bar shows the shell Needs You count as is', () => {
  const host = { ...shellHost([], [waiting('a', 'mac-1')]), needsYouCount: 7 };
  const counts = shellActivityForHost(host, [{ status: 'blocked' }]);
  assert.deepEqual([counts.sessionsWaiting, counts.needsYou, counts.runsGated], [1, 7, 1]);
});
