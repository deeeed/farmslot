import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { WorkspaceOpenHost } from './native-workspace-open.js';

let principal: string | undefined = 'operator';
mock.module('../../../resource-cache.js', {
  namedExports: {
    getResourceNativeOwnerId: () => principal,
    getResourceWorkspaceKey: () => undefined,
  },
});
const { restoreWorkspaceOpen, setWorkspaceOpen } = await import('./native-workspace-open.js');

const stored = new Map<string, string>();
const location = { hash: '' };
Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
Object.defineProperty(globalThis, 'history', {
  configurable: true,
  value: {
    replaceState: (_state: unknown, _title: string, hash: string) => (location.hash = hash),
  },
});
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    get length() {
      return stored.size;
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

function visit(
  sessionId: string,
  query = '',
  overrides: Partial<WorkspaceOpenHost> = {},
): WorkspaceOpenHost {
  location.hash = `#native?sessionId=${sessionId}${query}`;
  const host: WorkspaceOpenHost = {
    workspace: false,
    compact: false,
    fixedTarget: false,
    navigationRoute: 'native',
    selectedId: sessionId,
    selectedNodeId: 'local',
    ...overrides,
  };
  restoreWorkspaceOpen(host);
  return host;
}

beforeEach(() => {
  stored.clear();
  principal = 'operator';
});

test('Workspace returns to what the operator chose in each session', () => {
  setWorkspaceOpen(visit('s1'), true);
  assert.equal(visit('s1').workspace, true);
  assert.equal(visit('s2').workspace, false);
  setWorkspaceOpen(visit('s1'), false);
  assert.equal(visit('s1').workspace, false);
  // Switching sessions in the same view.
  setWorkspaceOpen(visit('s1'), true);
  const host = visit('s2');
  host.selectedId = 's1';
  restoreWorkspaceOpen(host);
  assert.equal(host.workspace, true);
});

test('an address opens its file for the visit; closing takes the file out of the address', () => {
  const host = visit('s1', '&nativeFile=a.ts&nativeFileLine=7&changesView=flat');
  assert.equal(host.workspace, true);
  assert.equal(visit('s1').workspace, false, 'opening a link saves nothing');

  const query = '&nativeFile=a.ts&nativeFileLine=7&changesView=flat';
  const closing = visit('s1', query);
  setWorkspaceOpen(closing, false);
  assert.equal(location.hash, '#native?sessionId=s1&changesView=flat');
  setWorkspaceOpen(closing, true);
  const params = new URLSearchParams(location.hash.split('?')[1]);
  assert.deepEqual([params.get('nativeFile'), params.get('nativeFileLine')], ['a.ts', '7']);
});

test('embedded views neither read nor save the choice', () => {
  setWorkspaceOpen(visit('s1'), true);
  const before = [...stored];
  for (const overrides of [
    { compact: true },
    { fixedTarget: true },
    { navigationRoute: 'copilot' as const },
  ]) {
    const host = visit('s1', '', overrides);
    assert.equal(host.workspace, false);
    setWorkspaceOpen(host, true);
    setWorkspaceOpen(host, false);
  }
  assert.deepEqual([...stored], before);
});

test('a reconnect without a known owner keeps Workspace as it is', () => {
  const host = visit('s1');
  setWorkspaceOpen(host, true);
  principal = undefined;
  restoreWorkspaceOpen(host);
  assert.equal(host.workspace, true);
  principal = 'operator';
  restoreWorkspaceOpen(host);
  assert.equal(host.workspace, true);
});
