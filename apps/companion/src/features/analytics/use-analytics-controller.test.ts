import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import * as protocol from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { mountHook } from '../../hooks/hook-harness.fixtures';

import * as model from './analytics-screen-model';
import type { AnalyticsScreenModel } from './use-analytics-controller';

const START = 10_000_000;

/** The real controller over a real view state; only navigation, time and the read are supplied. */
function mount(route = '', access = 'farm') {
  let params = new URLSearchParams(route);
  let now = START;
  let observation: Record<string, unknown> = { status: 'loading' };
  const selected: Array<ResourceQuery<unknown> | undefined> = [];
  const reread: unknown[] = [];
  const view = protocol.createViewStateContext({
    read: () => params,
    write: (next) => {
      params = next;
    },
    subscribe: () => () => {},
  });
  const hook = mountHook<[]>(
    new URL('./use-analytics-controller.ts', import.meta.url),
    'useAnalyticsController',
    {
      'expo-router': { useRouter: () => ({ push: () => undefined }) },
      'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
      '@farmslot/protocol': protocol,
      '@farmslot/protocol/client-cache': { resourceQuery },
      '../../components/view-state': { useViewState: () => view },
      '../../hooks/useResourceQuery': {
        useResourceQuery(query: ResourceQuery<unknown> | undefined) {
          selected.push(query);
          return observation;
        },
      },
      '../../hooks/useSharedClock': { useSharedClock: () => now },
      '../../lib/resource-cache': {
        getResourceCache: () => ({
          retry: async (query: ResourceQuery<unknown>) => void reread.push(query.params),
        }),
      },
      '../../lib/theme': { spacing: { xxxl: 32 } },
      '../../lib/use-workspace-render-access': { useWorkspaceRenderAccess: () => access },
      '../../store/held-connection': { useHeldConnection: () => true },
      './analytics-screen-model': model,
    },
  );
  return {
    render: () => hook.render() as AnalyticsScreenModel,
    params: () => selected.at(-1)?.params,
    route: () => params.toString(),
    reread,
    observe(next: Record<string, unknown>, at = START) {
      observation = next;
      now = at;
    },
  };
}

test('every control edits the route and the next render reads that selection', () => {
  const screen = mount();
  screen.render();
  assert.deepEqual(screen.params(), { include: ['cost'], window: '7d' });

  screen.render().actions.setRange('24h');
  screen.render().actions.toggleProject('core');
  screen.render();
  assert.deepEqual(screen.params(), { include: ['cost'], project: 'core', window: '24h' });

  screen.render().actions.setView('ops');
  screen.render().actions.toggleOpsFilter('host', 'mini');
  screen.render();
  assert.equal(screen.route(), 'range=24h&project=core&view=ops&host=mini');
  assert.deepEqual(screen.params(), {
    host: 'mini',
    include: ['ops'],
    project: 'core',
    window: '24h',
  });

  screen.render().actions.clearFilters();
  assert.equal(screen.render().state.hasFilters, false);
  assert.equal(screen.route(), 'range=24h&view=ops');
});

test('a link that cannot be queried is refused instead of reading something broader', () => {
  for (const route of ['range=custom&from=2026-12-10&to=2026-12-05', 'project=..%2Fx']) {
    const screen = mount(route);
    const { body } = screen.render().state;
    assert.equal(screen.params(), undefined, route);
    assert.ok(body.kind === 'message');
    assert.equal(body.tone, 'error');
  }
});

test('nothing is read outside a farm workspace', () => {
  const screen = mount('', 'native');
  screen.render();
  assert.equal(screen.params(), undefined);
});

test('a relative window is read again once it expires, and all time never is', () => {
  const expired = START + protocol.ANALYTICS_WINDOW_MAX_AGE_MS;
  const screen = mount();
  screen.observe({ status: 'ready', observedAt: START }, expired - 1);
  screen.render();
  assert.deepEqual(screen.reread, []);
  screen.observe({ status: 'ready', observedAt: START }, expired);
  screen.render();
  assert.deepEqual(screen.reread, [{ include: ['cost'], window: '7d' }]);

  const all = mount('range=all');
  all.observe({ status: 'ready', observedAt: START }, expired);
  all.render();
  assert.deepEqual(all.reread, []);
});
