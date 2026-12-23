import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { WorkspaceOpenHost } from './native-workspace-open.js';

const ME = 'operator';

const stored = new Map<string, string>();
// The gateway client connects from a browser as it loads; the owner is passed in instead.
mock.module('../../../gateway-client.js', { namedExports: { gateway: {} } });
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
const {
  endWorkspaceDropVisit,
  restoreWorkspaceOpen,
  setWorkspaceOpen,
  syncWorkspaceWithUrl,
  visitWorkspaceForDrop,
} = await import('./native-workspace-open.js');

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
  restoreWorkspaceOpen(host, ME);
  return host;
}

beforeEach(() => {
  stored.clear();
});

test('Workspace returns to what the operator chose in each session', () => {
  setWorkspaceOpen(visit('s1'), true, ME);
  assert.equal(visit('s1').workspace, true);
  assert.equal(visit('s2').workspace, false);
  setWorkspaceOpen(visit('s1'), false, ME);
  assert.equal(visit('s1').workspace, false);
  // Switching sessions in the same view.
  setWorkspaceOpen(visit('s1'), true, ME);
  const host = visit('s2');
  host.selectedId = 's1';
  restoreWorkspaceOpen(host, ME);
  assert.equal(host.workspace, true);
});

test('an address opens its file for the visit; closing takes the file out of the address', () => {
  const host = visit('s1', '&nativeFile=a.ts&nativeFileLine=7&changesView=flat');
  assert.equal(host.workspace, true);
  assert.equal(visit('s1').workspace, false, 'opening a link saves nothing');

  const query = '&nativeFile=a.ts&nativeFileLine=7&changesView=flat';
  const closing = visit('s1', query);
  setWorkspaceOpen(closing, false, ME);
  assert.equal(location.hash, '#native?sessionId=s1&changesView=flat');
  setWorkspaceOpen(closing, true, ME);
  const params = new URLSearchParams(location.hash.split('?')[1]);
  assert.deepEqual([params.get('nativeFile'), params.get('nativeFileLine')], ['a.ts', '7']);
});

test('a closed file is offered again to its owner only', () => {
  for (const [closedBy, reopenedBy, file] of [
    [ME, ME, 'a.ts'],
    [ME, 'someone-else', null],
    [undefined, ME, 'a.ts'],
    [undefined, 'someone-else', null],
  ] as const) {
    const host = visit('s1', '&nativeFile=a.ts');
    restoreWorkspaceOpen(host, closedBy);
    setWorkspaceOpen(host, false, closedBy);
    restoreWorkspaceOpen(host, ME);
    restoreWorkspaceOpen(host, reopenedBy);
    setWorkspaceOpen(host, true, reopenedBy);
    const params = new URLSearchParams(location.hash.split('?')[1]);
    assert.equal(params.get('nativeFile'), file, `${closedBy} then ${reopenedBy}`);

    // The same while a reconnect leaves the owner unknown for a moment.
    location.hash = '#native?sessionId=s1&nativeFile=b.ts';
    setWorkspaceOpen(host, false, ME);
    setWorkspaceOpen(host, true, undefined);
    assert.equal(location.hash.includes('b.ts'), reopenedBy === ME, `then ${reopenedBy} offline`);
  }
});

test('embedded views neither read nor save the choice', () => {
  setWorkspaceOpen(visit('s1'), true, ME);
  const before = [...stored];
  for (const overrides of [
    { compact: true },
    { fixedTarget: true },
    { navigationRoute: 'copilot' as const },
  ]) {
    const host = visit('s1', '', overrides);
    assert.equal(host.workspace, false);
    setWorkspaceOpen(host, true, ME);
    setWorkspaceOpen(host, false, ME);
  }
  assert.deepEqual([...stored], before);
});

test('a reconnect without a known owner keeps Workspace as it is', () => {
  const host = visit('s1');
  setWorkspaceOpen(host, true, ME);
  stored.clear();
  restoreWorkspaceOpen(host, undefined);
  restoreWorkspaceOpen(host, ME);
  assert.equal(host.workspace, true);
  restoreWorkspaceOpen(host, 'someone-else');
  assert.equal(host.workspace, false);
});

test('a link within the session opens Workspace, and Back returns to the saved state', () => {
  for (const saved of [false, true]) {
    setWorkspaceOpen(visit('s1'), saved, ME);
    const host = visit('s1');
    for (const [query, expected] of [
      ['&nativeFile=a.ts', true],
      ['', saved],
      ['&nativeDrop=board', true],
      ['', saved],
    ] as const) {
      location.hash = `#native?sessionId=s1${query}`;
      syncWorkspaceWithUrl(host, ME);
      assert.equal(host.workspace, expected, `${saved} ${query}`);
    }
    // Another session's address waits until that session is selected.
    location.hash = '#native?sessionId=s2&nativeFile=a.ts';
    syncWorkspaceWithUrl(host, ME);
    assert.equal(host.workspace, saved);
  }
});

test('leaving a Drop saves nothing and keeps the file the address moved to', () => {
  setWorkspaceOpen(visit('s1'), true, ME);
  const kept = visit('s1', '&nativeDrop=board');
  location.hash = '#native?sessionId=s1&nativeFile=a.ts';
  endWorkspaceDropVisit(kept, ME);
  assert.equal(location.hash, '#native?sessionId=s1&nativeFile=a.ts');
  assert.deepEqual([kept.workspace, visit('s1').workspace], [true, true]);

  // Nothing left in the address: Workspace stays because it was saved open.
  location.hash = '#native?sessionId=s1';
  endWorkspaceDropVisit(kept, ME);
  assert.equal(kept.workspace, true);

  // From the Drop to a file and then to neither: the visit lasts as long as the address names one.
  const moving = visit('s2', '&nativeDrop=board');
  location.hash = '#native?sessionId=s2&nativeFile=a.ts';
  endWorkspaceDropVisit(moving, ME);
  assert.equal(moving.workspace, true);
  location.hash = '#native?sessionId=s2';
  syncWorkspaceWithUrl(moving, ME);
  assert.equal(moving.workspace, false);

  // Workspace that came up only for the Drop goes with it.
  const host = visit('s2');
  host.workspace = true;
  visitWorkspaceForDrop(host);
  endWorkspaceDropVisit(host, ME);
  assert.deepEqual([host.workspace, visit('s2').workspace], [false, false]);
});
