import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import type { WorkspaceIndexResult } from '@farmslot/protocol';
import * as protocol from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { mountHook } from '../../hooks/hook-harness.fixtures';
import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import type { WorkspaceAccess } from '../../lib/workspace-access';
import * as workspaceAccess from '../../lib/workspace-access';
import * as workspaceFileLinks from '../../lib/workspace-file-links';

const workspace: NativeWorkspaceTarget = { sessionId: 's', executionNodeId: 'local', cwd: '/repo' };
const loading: ResourceQueryState<WorkspaceIndexResult> = { status: 'loading' };
const failed = {
  status: 'unsupported' as const,
  error: { code: 'METHOD_NOT_FOUND', message: 'Unknown method' },
};
const ready = (revision: string, full: string[], truncated = false) => ({
  status: 'ready' as const,
  data: { revision, source: 'git' as const, truncated, full },
});

function mount() {
  const live = {
    focused: true,
    access: 'farm' as WorkspaceAccess,
    state: loading,
    queries: new Set<unknown>(),
    refreshes: 0,
  };
  const hook = mountHook<[NativeWorkspaceTarget | undefined]>(
    new URL('./use-workspace-file-links.ts', import.meta.url),
    'useWorkspaceFileLinks',
    {
      '@farmslot/protocol': protocol,
      '../../hooks/useResourceQuery': {
        useResourceQuery: (query: unknown) => {
          if (query) live.queries.add(query);
          return query ? live.state : loading;
        },
      },
      '../../lib/resource-cache': {
        getResourceNativeOwnerId: () => 'me',
        getResourceCache: () => ({ retry: async () => void live.refreshes++ }),
      },
      '../../lib/use-workspace-render-access': { useWorkspaceRenderAccess: () => live.access },
      '../../lib/workspace-access': workspaceAccess,
      '../../lib/safe-navigation-focus': { useSafeIsFocused: () => live.focused },
      '../../lib/workspace-file-links': workspaceFileLinks,
    },
  );
  const render = (target: NativeWorkspaceTarget | undefined = workspace) =>
    hook.render(target) as workspaceFileLinks.InlineFileLinkFilter | undefined;
  return { live, hook, render };
}

test('a loading index links nothing yet, then links what it lists', () => {
  const { live, render } = mount();
  assert.equal(render()?.('NOW.md:1'), false);
  live.state = ready('1', ['NOW.md']);
  assert.equal(render()?.('NOW.md:1'), true);
  assert.equal(render()?.('templates/debrief.md'), false);
  assert.equal(live.queries.size, 1, 'rerenders share one query');
});

test('a truncated index links what it lists and leaves the rest as code', () => {
  const { live, render } = mount();
  live.state = ready('1', ['NOW.md'], true);
  assert.equal(render()?.('NOW.md:1'), true);
  assert.equal(render()?.('templates/debrief.md'), false);
});

test('an index that cannot be read links every path, until one arrives', () => {
  const { live, render } = mount();
  live.state = failed;
  assert.equal(render(), undefined);
  live.state = loading;
  assert.equal(render(), undefined, 'a retry does not drop the links');
  live.state = ready('1', ['NOW.md']);
  assert.equal(render()?.('templates/debrief.md'), false);
});

test('the filter changes only with the file list', () => {
  const { live, render } = mount();
  live.state = ready('1', ['NOW.md']);
  const first = render();
  live.state = ready('1', ['NOW.md']);
  assert.equal(render(), first, 'the same revision');
  live.state = { ...ready('1', ['NOW.md']), status: 'stale', error: failed.error };
  assert.equal(render(), first, 'a failed reread');
  live.focused = false;
  assert.equal(render(), first, 'a screen in the background');
  live.focused = true;
  live.state = ready('2', ['NOW.md', 'b.md']);
  assert.notEqual(render(), first);
  assert.equal(render()?.('b.md:1'), true);
});

test('a background screen reads nothing, and another session does not borrow this index', () => {
  const { live, render } = mount();
  live.focused = false;
  render();
  assert.equal(live.queries.size, 0);
  live.focused = true;
  live.state = ready('1', ['NOW.md']);
  render();
  live.state = loading;
  assert.equal(render({ ...workspace, sessionId: 'other' })?.('NOW.md:1'), false);
});

test('each focus refreshes the list once, whatever rerenders between', () => {
  const { live, render } = mount();
  render();
  render({ ...workspace });
  assert.equal(live.refreshes, 1);
  live.focused = false;
  render();
  assert.equal(live.refreshes, 1);
  live.focused = true;
  render();
  assert.equal(live.refreshes, 2, 'files may have changed while the screen was away');
});

test('access that cannot observe the index keeps its links and asks for none', () => {
  const { live, render } = mount();
  live.access = 'native';
  assert.equal(render(), undefined);
  assert.equal(live.queries.size, 0);
});

test('a conversation that cannot read files keeps its links and asks for no index', () => {
  const { live, hook } = mount();
  assert.equal(hook.render(undefined), undefined);
  assert.equal(live.queries.size, 0);
});
