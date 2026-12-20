import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { Methods } from '@farmslot/protocol';
import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { resourceReadMessages } from '../../lib/resource-read-status';
import { sessionsScope, type SessionsView } from '../../lib/workbench-sessions';

import type { WorkersObservations } from './use-workers-observations';

const refused: ResourceQueryState = {
  status: 'error',
  error: { code: 'AUTH_FORBIDDEN', message: 'refused' },
};
const runs: ResourceQueryState = { status: 'ready', data: { runs: [] } };
let chats = refused;
/** The gateway of an operator: the workbench and the panes are refused, chats may be. */
const cache = {
  observe: () => () => {},
  read: (query: ResourceQuery<unknown>) =>
    query.method === Methods.NATIVE_SESSION_LIST ? chats : refused,
};
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => cache,
    getResourceNativeOwnerId: () => 'operator-1',
    getResourceWorkspaceKey: () => 'farm',
    subscribeResourceCache: () => () => {},
  },
});
mock.module('../../lib/run-collections', {
  namedExports: { openNativeRunHistory: async () => {}, retryNativeRuns: async () => {} },
});
const connection = { principalId: 'operator-1', workspaceAccess: 'farm' };
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: (pick: (s: typeof connection) => unknown) => pick(connection),
  },
});
const runStore = { observation: runs };
mock.module('../../store/runs', {
  namedExports: { useRunStore: (pick: (s: typeof runStore) => unknown) => pick(runStore) },
});
mock.module('../copilot/use-copilot-controller', {
  namedExports: { useCopilotController: () => ({ viewModel: {} }) },
});

test('an operator who owns no chats reads their runs without a refusal', async (t) => {
  const { useWorkersObservations } = await import('./use-workers-observations');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  t.after(() => {
    act(() => root.unmount());
    dom.restore();
  });
  let seen!: WorkersObservations;
  function Probe({ view }: { view: SessionsView }) {
    seen = useWorkersObservations({
      focused: true,
      scope: sessionsScope(view),
      showClosed: false,
      view,
      watchesChats: true,
      watchesPanes: true,
    });
    return null;
  }
  const messages = async (facet: SessionsView['facet']) => {
    const view: SessionsView = { facet, kind: 'all', query: '' };
    await act(async () => root.render(React.createElement(Probe, { view })));
    const reads = [
      ...(seen.ownRows ? [] : [{ observation: seen.list.observation, label: 'sessions' }]),
      ...(seen.readsPanes ? [{ observation: seen.panes, label: 'workers' }] : []),
      ...(seen.readsChats ? [{ observation: seen.chats, label: 'chats' }] : []),
      ...(seen.runs ? [{ observation: seen.runs, label: 'runs' }] : []),
    ];
    return resourceReadMessages(reads, 0, true, true).join(' ');
  };

  assert.equal(await messages('all'), '');
  assert.equal(seen.primary, runs);
  // Chats alone have nothing to stand in for them.
  assert.match(await messages('chats'), /chats/);

  // A failure that is no refusal is still said.
  chats = { status: 'error', error: { code: 'INTERNAL_ERROR', message: 'chats broke' } };
  assert.match(await messages('all'), /chats broke/);
  assert.equal(seen.primary, chats);
});
