import assert from 'node:assert/strict';
import test from 'node:test';

import type { TmuxWorkerWatchEntry } from '@farmslot/protocol';

import type { CopilotCardModel } from '../../lib/sessions-screen';
import { buildSessionListItems } from '../../lib/workbench-sessions';
import {
  redactWatchedRun,
  type ResolvedWatchlistItem,
  resolveWatchlistItems,
  toggleRunWatchItem,
} from '../../store/watchlist-model';

import { filterWatchSectionBySearch } from './workers-list-model';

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

test('an empty search keeps the Co-Pilot card and every watched item', () => {
  assert.deepEqual(watchTypes(''), [
    'copilot-pinned',
    'watch-header',
    'orchestrator-watch',
    'orchestrator-watch',
    'watch-entry',
    'watch-entry',
  ]);
  assert.equal(watchTypes('   ').length, 6);
});

test('Watchlist search follows the Sessions grammar: kind, state, run, branch and quoted text', () => {
  assert.deepEqual(watchTypes('kind:run'), [
    'watch-header',
    'orchestrator-watch',
    'orchestrator-watch',
  ]);
  assert.deepEqual(watchTypes('kind:terminal'), ['watch-header', 'watch-entry', 'watch-entry']);
  assert.deepEqual(watchTypes('kind:copilot'), ['copilot-pinned']);
  // Every watched card here is live, so state:closed keeps none of them.
  assert.equal(watchTypes('state:active').length, 6);
  assert.deepEqual(watchTypes('state:closed'), []);
  assert.deepEqual(watchTypes('run:run-2'), ['watch-header', 'orchestrator-watch']);
  assert.deepEqual(watchTypes('branch:feat/header-polish'), ['watch-header', 'watch-entry']);
  assert.deepEqual(watchTypes('"Header polish"'), ['watch-header', 'orchestrator-watch']);
  // Cards carry no PR or ticket facts: those qualifiers never match by accident.
  assert.deepEqual(watchTypes('pr:3183'), []);
  assert.deepEqual(watchTypes('ticket:FS-12'), []);
  // Text the grammar refuses shows no watched cards, like the session rows.
  assert.deepEqual(watchTypes('kind:bogus'), []);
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
  assert.deepEqual(watchTypes('copilot'), ['copilot-pinned']);
  assert.deepEqual(watchTypes('opus'), ['copilot-pinned']);
});

test('the Watchlist header disappears when no watched item matches the search', () => {
  const types: string[] = watchTypes('nothing-matches-this');
  assert.ok(!types.includes('watch-header'));
  assert.equal(types.length, 0);
});

test('plain text finds run ids and the pane session shown on the card', () => {
  assert.deepEqual(watchTypes('run-2'), ['watch-header', 'orchestrator-watch']);
  // Both panes live in tmux session `dev`, which their cards show.
  assert.deepEqual(watchTypes('dev'), ['watch-header', 'watch-entry', 'watch-entry']);
  assert.deepEqual(watchTypes('%2'), ['watch-header', 'watch-entry']);
});

test('search never reaches under a redacted watched run', () => {
  const [pinned] = resolveWatchlistItems(
    toggleRunWatchItem([], {
      runId: '8a5091a6-38a0-4c1e',
      slotId: 'slot-9',
      title: 'SECRET-TICKET',
      project: 'secret-project',
    }),
    {},
  );
  assert.ok(pinned);
  for (const owner of ['foreign', 'unknown'] as const) {
    const redacted = redactWatchedRun(pinned, owner);
    const found = (query: string) =>
      filterWatchSectionBySearch({
        query,
        copilotCard: undefined,
        orchestratorWatchItems: [redacted],
        watchEntries: [],
      }).orchestratorWatchItems.length;
    for (const hidden of ['SECRET', 'slot-9', 'secret-project', 'run:8a5091a6-38a0-4c1e']) {
      assert.equal(found(hidden), 0, `${owner} run is not found by ${hidden}`);
    }
    assert.equal(found('kind:run'), 1, `${owner} run still answers what its card shows`);
  }
  // The unknown-owner card shows its short id, so that is searchable; the foreign card is not.
  const shortId = (owner: 'foreign' | 'unknown') =>
    filterWatchSectionBySearch({
      query: '8a5091a6',
      copilotCard: undefined,
      orchestratorWatchItems: [redactWatchedRun(pinned, owner)],
      watchEntries: [],
    }).orchestratorWatchItems.length;
  assert.equal(shortId('unknown'), 1);
  assert.equal(shortId('foreign'), 0);
});
