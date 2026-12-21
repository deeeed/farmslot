import assert from 'node:assert/strict';
import test from 'node:test';

import type { TmuxWorkerWatchEntry } from '@farmslot/protocol';

import type { CopilotCardModel } from '../../lib/sessions-screen';
import { buildSessionListItems } from '../../lib/workbench-sessions';
import type { ResolvedWatchlistItem } from '../../store/watchlist-model';

import { filterWatchSectionBySearch, watchSearchTerms } from './workers-list-model';

const copilotCard: CopilotCardModel = {
  title: 'Co-Pilot',
  statusLine: 'Running on macwork',
  modelLine: 'opus',
  statusLabel: 'Live',
  statusTone: 'ok',
  active: true,
};

function watchedRun(id: string, title: string, subtitle: string): ResolvedWatchlistItem {
  return {
    item: { kind: 'run', id: `run:${id}`, runId: id, title, addedAt: '2026-12-01T00:00:00Z' },
    title,
    subtitle,
    live: true,
    pulsing: false,
    statusLabel: 'Working',
    statusTone: 'running',
    talkHref: { pathname: '/workspace/run/[runId]/timeline', params: { runId: id, recipeRun: '' } },
  };
}

function watchedPane(target: string, title: string, branch: string): TmuxWorkerWatchEntry {
  const ref = { nodeId: 'macwork', session: 'dev', target };
  return {
    id: `macwork:${target}`,
    ref,
    live: true,
    item: { id: `macwork:${target}`, nodeId: 'macwork', target, pinnedAt: 1, ref, title, branch },
  };
}

const orchestratorWatchItems = [
  watchedRun('run-1', 'Header polish', 'farmslot · PR #3183'),
  watchedRun('run-2', 'Gateway drain', 'farmslot · node'),
];
const watchEntries = [
  watchedPane('%1', 'claude lane 162', 'feat/header-polish'),
  watchedPane('%2', 'vim notes', 'main'),
];

const watchTypes = (query: string) =>
  buildSessionListItems({
    ...filterWatchSectionBySearch({ query, copilotCard, orchestratorWatchItems, watchEntries }),
    inspecting: false,
    workerRows: [],
  }).map((item) => item.type);

test('watchSearchTerms keeps free text and qualifier values, dropping state/kind/lease', () => {
  assert.deepEqual(watchSearchTerms('  Header  pr:#3183 state:active kind:native repo:farmslot '), [
    'header',
    '3183',
    'farmslot',
  ]);
  assert.deepEqual(watchSearchTerms('state:closed'), []);
  assert.deepEqual(watchSearchTerms(''), []);
});

test('an empty search keeps the Co-Pilot card and every watched item', () => {
  assert.deepEqual(watchTypes(''), [
    'copilot-pinned',
    'watch-header',
    'orchestrator-watch',
    'orchestrator-watch',
    'watch-entry',
    'watch-entry',
  ]);
  // Only qualifiers that say nothing about card text: nothing is narrowed.
  assert.equal(watchTypes('state:active').length, 6);
});

test('a search narrows watched runs, tmux panes and the Co-Pilot card to matches', () => {
  const narrowed = filterWatchSectionBySearch({
    query: 'header',
    copilotCard,
    orchestratorWatchItems,
    watchEntries,
  });
  assert.equal(narrowed.copilotCard, undefined);
  assert.deepEqual(
    narrowed.orchestratorWatchItems.map((entry) => entry.item.id),
    ['run:run-1'],
  );
  assert.deepEqual(
    narrowed.watchEntries.map((entry) => entry.id),
    ['macwork:%1'],
  );
  assert.deepEqual(watchTypes('header'), ['watch-header', 'orchestrator-watch', 'watch-entry']);
  assert.deepEqual(watchTypes('pr:3183'), ['watch-header', 'orchestrator-watch']);
  assert.deepEqual(watchTypes('copilot'), ['copilot-pinned']);
  assert.deepEqual(watchTypes('opus'), ['copilot-pinned']);
});

test('the Watchlist header disappears when no watched item matches the search', () => {
  const types: string[] = watchTypes('nothing-matches-this');
  assert.ok(!types.includes('watch-header'));
  assert.equal(types.length, 0);
});
