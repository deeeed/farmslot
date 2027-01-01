import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTmuxWorkerWatchItem, type TmuxWorkerSummary } from '@farmslot/protocol';

import { reconcileTerminalWatchlist } from '../split-view-model.js';

import {
  buildSessionDirectory,
  groupTmuxSessions,
  watchlistTargets,
} from './session-directory-model.js';
import { switchWorkerWindow, workerWindowTabs } from './worker-window-tabs.js';

function pane(
  window: string,
  target: string,
  state: TmuxWorkerSummary['status']['state'],
  active = true,
): TmuxWorkerSummary {
  return {
    ref: { nodeId: 'node-a', session: 'dev', window, windowName: `win-${window}`, target },
    command: 'zsh',
    active,
    status: { label: state ?? '', state, source: 'hook', confidence: 'high' },
  };
}

const idle = pane('1', '%1', 'idle');
const working = pane('2', '%2', 'active');
const stalled = pane('2', '%3', 'stale', false);
const waiting = pane('10', '%4', 'waiting');
const other = { ...idle, ref: { ...idle.ref, nodeId: 'node-b' } };

test('one row per node and session counts windows, not panes or stars, and opens the most urgent pane', () => {
  const workers = [idle, stalled, working, waiting, other];
  const watches = reconcileTerminalWatchlist([createTmuxWorkerWatchItem(idle)], workers);
  const sessions = groupTmuxSessions(workers, watches);
  assert.equal(sessions.length, 2);
  const directory = buildSessionDirectory({
    group: 'flat',
    matchingNative: [],
    nativeRanked: false,
    tmuxSessions: sessions,
    runs: [],
    openWorkers: [working.ref],
    showIdleShells: false,
  });
  assert.equal(directory.hiddenIdleShells, 1);
  assert.equal(directory.entryCount, 1);
  const row = directory.view.groups[0]?.nodes[0]?.session.source;
  assert.ok(row?.kind === 'tmux');
  assert.equal(row.title, 'dev');
  assert.equal(row.windowCount, 3);
  assert.equal(row.watchEntry, watches[0]);
  assert.equal(row.open, working.ref);
  assert.equal(row.attention.kind, 'needs-input');
  assert.equal(row.ref, waiting.ref);
  assert.equal(groupTmuxSessions([idle, stalled, working], [])[0]?.worker, working);
  assert.equal(groupTmuxSessions([idle, stalled], [])[0]?.worker, stalled);
});

test('worker tabs resolve the attached stream, sort numeric windows and target the active pane in each sibling', () => {
  const current = { nodeId: 'node-a', session: 'dev', target: '%4' };
  const tabs = workerWindowTabs([waiting, other, stalled, working, idle], current);
  assert.deepEqual(
    tabs.map(({ index, name, active, ref }) => [index, name, active, ref.target]),
    [
      [1, 'win-1', false, '%1'],
      [2, 'win-2', false, '%2'],
      [10, 'win-10', true, '%4'],
    ],
  );
  assert.equal(workerWindowTabs([stalled, working], stalled.ref)[0]?.ref, stalled.ref);
});

test('a tab replaces the visible tile even if its destination is selected beyond the layout cap', () => {
  const selected = [idle.ref, working.ref, other.ref];
  const switched = switchWorkerWindow(selected, idle.ref, working.ref);
  assert.deepEqual(switched.slice(0, 1), [working.ref]);
  assert.deepEqual(switched, [working.ref, idle.ref, other.ref]);
  assert.deepEqual(switchWorkerWindow(selected, idle.ref, waiting.ref), [
    waiting.ref,
    working.ref,
    other.ref,
  ]);
});

test('a closed watched pane opens a surviving window on the same node without rewriting the star', () => {
  const watches = reconcileTerminalWatchlist([createTmuxWorkerWatchItem(idle)], [other, waiting]);
  assert.equal(watchlistTargets(watches, [other, waiting])[0]?.ref, waiting.ref);
  assert.equal(watchlistTargets(watches, [other])[0]?.ref, idle.ref);
  assert.equal(watches[0]?.ref, idle.ref);
});

test('tmux needs-input rolls up as attention while queued chats roll up as running', () => {
  const tmuxSessions = groupTmuxSessions([waiting], []);
  const directory = buildSessionDirectory({
    group: 'flat',
    matchingNative: [
      {
        session: {
          id: 'chat-queued',
          executionNodeId: 'node-a',
          state: 'idle',
          queuedCount: 2,
          runner: 'codex',
          cwd: '/tmp/repo',
        } as Parameters<typeof buildSessionDirectory>[0]['matchingNative'][number]['session'],
        attention: { kind: 'working', label: 'Queued' },
      },
      {
        session: {
          id: 'chat-submitting',
          executionNodeId: 'node-a',
          state: 'waiting',
          queuedCount: 1,
          runner: 'codex',
          cwd: '/tmp/repo',
        } as Parameters<typeof buildSessionDirectory>[0]['matchingNative'][number]['session'],
        attention: { kind: 'working', label: 'Running' },
      },
    ],
    nativeRanked: false,
    tmuxSessions,
    runs: [],
    openWorkers: [],
    showIdleShells: true,
  });
  const nodes = directory.view.groups[0]?.nodes ?? [];
  const tmuxNode = nodes.find((node) => node.session.source.kind === 'tmux');
  const queuedNode = nodes.find((node) => node.session.id === 'chat-queued');
  const submittingNode = nodes.find((node) => node.session.id === 'chat-submitting');
  assert.equal(tmuxNode?.rollup.status, 'attention');
  assert.equal(tmuxNode?.rollup.attention, 1);
  assert.equal(queuedNode?.rollup.status, 'running');
  assert.equal(queuedNode?.rollup.attention, 0);
  assert.equal(submittingNode?.rollup.status, 'running');
  assert.equal(submittingNode?.rollup.attention, 0);
});
