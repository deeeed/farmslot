import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import {
  Methods,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchFacet,
} from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';

import type { WorkbenchInspector } from './use-workbench-inspector';
import type { WorkbenchAccess } from './use-workers-observations';

mock.module('expo-router', { namedExports: {} });
mock.module('react-native', { namedExports: { Platform: { OS: 'ios' } } });

/** The gateway of an operator: every workbench read is refused. */
const refused: ResourceQueryState = {
  status: 'error',
  error: { code: 'AUTH_FORBIDDEN', message: 'refused' },
};
const asked: string[] = [];
const cache = {
  observe(query: ResourceQuery<unknown>) {
    asked.push(query.method);
    return () => {};
  },
  read: () => refused,
};
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceWorkspaceKey: () => 'farm',
    subscribeResourceCache: () => () => {},
  },
});

test('a link to a selected session takes a reader without the workbench to their own rows', async (t) => {
  const { useWorkbenchInspector } = await import('./use-workbench-inspector');
  const { LocalViewStateProvider, useViewState } = await import('../../components/view-state');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  let inspector!: WorkbenchInspector;
  let state!: ReturnType<typeof useViewState>;
  const cards: string[] = [];
  function Probe({ access }: { access: WorkbenchAccess }) {
    state = useViewState();
    inspector = useWorkbenchInspector(true, access);
    cards.push(inspector.selected);
    return null;
  }
  const show = async (access: WorkbenchAccess) =>
    act(async () =>
      root.render(
        React.createElement(LocalViewStateProvider, null, React.createElement(Probe, { access })),
      ),
    );
  const follow = async (facet: WorkbenchFacet, selected: string) =>
    act(async () =>
      state.update((values) => {
        values.set(WORKBENCH_FACET_FIELD, facet);
        values.set(WORKBENCH_SEL_FIELD, selected);
      }),
    );
  const view = () => [state.get(WORKBENCH_FACET_FIELD), state.get(WORKBENCH_SEL_FIELD)];

  // Under Tmux no list was read yet, so one row of it is asked for first.
  for (const [facet, selected, answer, shown] of [
    ['all', 'run:r1', 'refused', 'runs'],
    ['needs-you', 'run:r1', 'refused', 'runs'],
    ['tmux', 'run:r1', 'unasked', 'runs'],
    ['needs-you', 'native:local/8a5091a6-38a0-4b55-9d0e-1f2a3b4c5d6e', 'refused', 'all'],
  ] as const) {
    await show('asking');
    await follow(facet, selected);
    assert.deepEqual(view(), [facet, selected], 'nothing changes before the gateway answers');
    await show(answer);
    assert.deepEqual(view(), [shown, ''], `${facet} ${selected}`);
  }

  assert.deepEqual([...new Set(cards)], [''], 'no refused card is ever shown');
  assert.ok(!asked.includes(Methods.WORKBENCH_GET));
});
