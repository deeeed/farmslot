import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTmuxWorkerWatchItem, type TmuxWorkerSummary } from '@farmslot/protocol';

import { reconcileTerminalWatchlist } from '../split-view-model.js';

import { buildSessionDirectory, groupTmuxSessions } from './session-directory-model.js';
import { workerWindowTabs } from './worker-window-tabs.js';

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
