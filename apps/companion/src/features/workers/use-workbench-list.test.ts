import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import {
  normalizeWorkbenchListParams,
  type WorkbenchListParams,
  type WorkbenchListResult,
  type WorkbenchRecord,
} from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import type { SessionsView } from '../../lib/workbench-sessions';

const run = (runId: string): WorkbenchRecord => ({
  key: `run:${runId}`,
  ref: { entity: 'run', runId },
  archetype: 'run',
  title: runId,
  roles: {},
  executionCount: 1,
  links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
  tmuxLinkCount: 0,
  attention: { descendantCount: 0 },
  leases: [],
  leasesOverflow: false,
  layers: { passive: { failingChecks: 0 } },
  updatedAt: '2026-12-18T10:00:00.000Z',
  revision: 'r',
});

/** A cache port over a small gateway: two pages per revision, and `state` queries held back. */
let revision = 'r1';
let held = false;
const states = new Map<string, ResourceQueryState>();
const listeners = new Map<string, Set<() => void>>();

function answer({ cursor, query }: WorkbenchListParams): WorkbenchListResult {
  if (cursor && !cursor.startsWith(revision)) return { stale: true, revision };
  const name = `${revision}-${query?.split(' ')[0] ?? 'all'}`;
  return {
    stale: false,
    revision,
    rows: cursor ? [run(`${name}-2`)] : [run(`${name}-0`), run(`${name}-1`)],
    ...(cursor ? {} : { nextCursor: `${revision}:2` }),
    total: 3,
    counts: { all: 3, 'needs-you': 1, runs: 3, chats: 0, tmux: 0, 'holding-device': 0 },
    generatedAt: '2026-12-18T10:00:00.000Z',
  };
}

function read(query: ResourceQuery<unknown>) {
  const params = normalizeWorkbenchListParams(query.params);
  assert.ok(params.ok, 'the gateway accepts every request the tab sends');
  states.set(query.id, { status: 'ready', data: answer(query.params as WorkbenchListParams) });
  for (const listener of listeners.get(query.id) ?? []) listener();
}

const loading: ResourceQueryState = { status: 'loading' };
const cache = {
  observe(query: ResourceQuery<unknown>, listener: () => void) {
    const set = listeners.get(query.id) ?? new Set();
    listeners.set(query.id, set.add(listener));
    if (!held && !states.has(query.id)) read(query);
    return () => set.delete(listener);
  },
  read: (query: ResourceQuery<unknown>) => states.get(query.id) ?? loading,
  retry: async (query: ResourceQuery<unknown>) => read(query),
};
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceWorkspaceKey: () => 'farm',
    subscribeResourceCache: () => () => {},
  },
});

test('pages join live rows, restart when the rows moved, and typing never blanks them', async (t) => {
  const { useWorkbenchList } = await import('./use-workbench-list');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  let list!: ReturnType<typeof useWorkbenchList>;
  function Probe({ active = true, view }: { active?: boolean; view: SessionsView }) {
    list = useWorkbenchList({ active, showClosed: false, view });
    return null;
  }
  const show = async (view: SessionsView, active = true) =>
    act(async () => root.render(React.createElement(Probe, { active, view })));
  const keys = () => list.rows?.map((row) => row.key) ?? [];
  const everything: SessionsView = { facet: 'all', kind: 'all', query: '' };

  await show(everything);
  assert.deepEqual(keys(), ['run:r1-state:active-0', 'run:r1-state:active-1']);
  assert.equal(list.remaining, 1);
  await act(async () => list.loadMore());
  assert.equal(keys().length, 3);
  assert.deepEqual([list.remaining, list.loadingMore], [0, false]);

  // The rows move before the next page is asked for: the old cursor answers stale.
  await show({ ...everything, query: 'lead' });
  revision = 'r2';
  await act(async () => list.loadMore());
  assert.deepEqual(keys(), ['run:r2-lead-0', 'run:r2-lead-1']);
  assert.deepEqual([list.remaining, list.loadingMore], [1, false]);

  // New text still being read, or refused, keeps the rows; another facet's never show.
  held = true;
  await show({ ...everything, query: 'leader' });
  assert.deepEqual(keys(), ['run:r2-lead-0', 'run:r2-lead-1']);
  // Their next page belongs to the old text, so it waits for the new text's first page.
  assert.equal(list.remaining, 0);
  await act(async () => list.loadMore());
  assert.equal(list.loadingMore, false);
  assert.ok(
    ![...states.keys(), ...listeners.keys()].some((id) => /leader.*r2:2|r2:2.*leader/.test(id)),
  );
  await show({ ...everything, query: 'lead' });
  held = false;
  await act(async () => list.loadMore());
  held = true;
  await show({ ...everything, query: 'leader' });
  assert.deepEqual(keys(), ['run:r2-lead-0', 'run:r2-lead-1', 'run:r2-lead-2']);
  await show({ ...everything, query: 'pr:x' });
  assert.equal(keys()[0], 'run:r2-lead-0');
  assert.match(list.refusal, /pr:/);
  await show({ ...everything, facet: 'runs' });
  assert.deepEqual([keys(), list.loading], [[], true]);
  held = false;
  await show({ ...everything, query: 'leader' });
  assert.deepEqual([keys()[0], list.remaining], ['run:r2-leader-0', 1]);
  await act(async () => list.loadMore());
  assert.deepEqual(keys(), ['run:r2-leader-0', 'run:r2-leader-1', 'run:r2-leader-2']);

  // Rows held while Tmux shows its panes are still All's: a Tmux search never starts from them.
  const tmux: SessionsView = { facet: 'tmux', kind: 'all', query: '' };
  await show(tmux, false);
  held = true;
  await show({ ...tmux, query: 'metro' });
  assert.deepEqual([keys(), list.loading], [[], true]);
  await show(everything);
  await show(tmux, false);
  await show({ ...tmux, query: 'pr:x' });
  assert.deepEqual(keys(), []);
  held = false;
});
