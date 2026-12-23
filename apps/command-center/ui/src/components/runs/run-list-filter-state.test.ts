import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import 'lit';

import { installFakeGateway } from '../../testing/fake-gateway.js';

import type { RunListState } from './run-list-state.js';

function installLocation(t: TestContext, hash: string) {
  const old = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = { hash };
  const replace = (_state: unknown, _title: string, next?: string) => {
    if (next) location.hash = next;
  };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: { pushState: replace, replaceState: replace },
  });
  t.after(() => {
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return location;
}

async function createState(t: TestContext, hash: string) {
  installFakeGateway(t);
  const location = installLocation(t, hash);
  const { RunListState: Ctor } = await import('./run-list-state.js');
  const view = Object.create(Ctor.prototype) as RunListState;
  Object.assign(view, {
    requestUpdate() {},
    refreshTagFilter: async () => {},
    refreshFamilyFilter: async () => {},
  });
  Object.assign(view, {
    tab: 'active',
    statusFilter: 'all',
    flowFilter: '',
    laneFilter: '',
    familyFilter: '',
    familyRuns: null,
    tagFilter: '',
    sortBy: 'newest',
    searchQuery: '',
    selectedRunId: '',
    selectedIds: new Set<string>(),
  });
  view.restoreHashState();
  const params = () => new URLSearchParams(location.hash.split('?')[1] ?? '');
  return { view, params };
}

test('Active is the default view and All or legacy History deep links still restore', async (t) => {
  const plain = await createState(t, '#sessions?kind=run');
  assert.equal(plain.view.tab, 'active');

  const all = await createState(t, '#sessions?kind=run&runsTab=all');
  assert.equal(all.view.tab, 'all');
  all.view.setTab('active');
  assert.equal(all.params().get('runsTab'), null);

  const history = await createState(t, '#sessions?kind=run&runsTab=history&status=failed');
  assert.equal(history.view.tab, 'history');
  assert.equal(history.view.statusFilter, 'failed');
  history.view._persistHashState();
  assert.equal(history.params().get('runsTab'), 'history');
});

test('the Failed link restores independently of the All status filter', async (t) => {
  const { view } = await createState(t, '#sessions?kind=run&runsTab=failed&status=done');
  assert.equal(view.tab, 'failed');
  assert.equal(view.statusFilter, 'done');
});

test('a tag leaves Active for All in one step and a deep-linked tag opens All', async (t) => {
  const linked = await createState(t, '#sessions?kind=run&tag=perps');
  assert.equal(linked.view.tab, 'all');
  assert.equal(linked.view.tagFilter, 'perps');

  const { view, params } = await createState(t, '#sessions?kind=run');
  view.toggleTagFilter('Perps');
  assert.equal(view.tab, 'all');
  assert.equal(view.tagFilter, 'perps');
  assert.equal(params().get('tag'), 'perps');
  view.toggleTagFilter('perps');
  assert.equal(view.tagFilter, '');
  assert.equal(params().get('tag'), null);

  // An Active view narrowed by a tag keeps its tab across a reload.
  view.setTagFilter('perps');
  view.setTab('active');
  assert.equal(params().get('runsTab'), 'active');
  view.restoreHashState();
  assert.equal(view.tab, 'active');
});

test('legacy lanes still parse and Clear filters resets every filter in one click', async (t) => {
  const { view, params } = await createState(
    t,
    '#sessions?kind=run&runsTab=history&lane=production&status=done&flow=qa&q=abc&tag=x&family=f1&sort=oldest',
  );
  assert.equal(view.laneFilter, 'production');
  view.clearFilters();
  assert.equal(view.tab, 'all');
  assert.equal(view.laneFilter, '');
  assert.equal(view.statusFilter, 'all');
  assert.equal(view.flowFilter, '');
  assert.equal(view.searchQuery, '');
  assert.equal(view.tagFilter, '');
  assert.equal(view.familyFilter, '');
  assert.equal(view.sortBy, 'oldest');
  assert.equal(params().toString(), 'kind=run&runsTab=all&sort=oldest');

  view.setLaneFilter('comparison');
  assert.equal(params().get('lane'), 'comparison');
});
