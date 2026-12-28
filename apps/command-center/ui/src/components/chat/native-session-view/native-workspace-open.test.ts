import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { FakeControllerHost } from '../../../testing/fake-controller-host.js';

import type { WorkspaceOpenHost } from './native-workspace-open.js';

const ME = 'operator';

const stored = new Map<string, string>();
/** Who is known to be looking, as the gateway connection reports it. */
let operator: string | undefined = ME;
mock.module('../../../utils/panel-state-scope.js', {
  namedExports: { panelStateScope: () => operator },
});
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
  createSessionWorkbench,
  endWorkspaceDropVisit,
  isWorkspaceShown,
  openDropAlone,
  openInSessionWorkspace,
  setWorkspaceOpen,
  syncWorkspaceWithUrl,
  visitWorkspace,
} = await import('./native-workspace-open.js');

class SessionHost extends FakeControllerHost implements WorkspaceOpenHost {
  compact = false;
  worker?: WorkspaceOpenHost['worker'];
  fixedTarget = false;
  navigationRoute: WorkspaceOpenHost['navigationRoute'] = 'native';
  selectedNodeId = 'local';
  workspaceAllowed = true;
  externalWorkspace = false;
  readonly workbench = createSessionWorkbench(this, { render: () => undefined });
  constructor(public selectedId: string) {
    super();
  }
}

/** One render of the view, which notices whose session it shows. */
const update = (host: SessionHost) => host.workbench.hostUpdate();

/** A view as a page load or a chosen session builds it. */
function visit(sessionId: string, query = '', overrides: Partial<SessionHost> = {}): SessionHost {
  location.hash = `#native?sessionId=${sessionId}${query}`;
  const host = Object.assign(new SessionHost(sessionId), overrides);
  update(host);
  return host;
}
const params = () => new URLSearchParams(location.hash.split('?')[1]);

beforeEach(() => {
  stored.clear();
  operator = ME;
});

test('Workspace returns to what the operator chose in each session', () => {
  setWorkspaceOpen(visit('s1'), true);
  assert.equal(isWorkspaceShown(visit('s1')), true);
  assert.equal(isWorkspaceShown(visit('s2')), false);
  setWorkspaceOpen(visit('s1'), false);
  assert.equal(isWorkspaceShown(visit('s1')), false);
  // Switching sessions in the same view.
  setWorkspaceOpen(visit('s1'), true);
  const host = visit('s2');
  host.selectedId = 's1';
  update(host);
  assert.equal(isWorkspaceShown(host), true);
});

test('an address opens its file for the visit; closing takes the file out of the address', () => {
  const query = '&nativeFile=a.ts&nativeFileLine=7&changesView=flat';
  assert.equal(isWorkspaceShown(visit('s1', query)), true);
  assert.equal(isWorkspaceShown(visit('s1')), false, 'opening a link saves nothing');

  const closing = visit('s1', query);
  setWorkspaceOpen(closing, false);
  assert.equal(location.hash, '#native?sessionId=s1&changesView=flat');
  setWorkspaceOpen(closing, true);
  assert.deepEqual([params().get('nativeFile'), params().get('nativeFileLine')], ['a.ts', '7']);
});

test('a closed file is offered again to its owner only', () => {
  for (const [closedBy, reopenedBy, file] of [
    [ME, ME, 'a.ts'],
    [ME, 'someone-else', null],
    [undefined, ME, 'a.ts'],
  ] as const) {
    operator = closedBy;
    const host = visit('s1', '&nativeFile=a.ts');
    setWorkspaceOpen(host, false);
    operator = ME;
    update(host);
    operator = reopenedBy;
    update(host);
    setWorkspaceOpen(host, true);
    assert.equal(params().get('nativeFile'), file, `${closedBy} then ${reopenedBy}`);

    // The same while a reconnect leaves the owner unknown for a moment.
    location.hash = '#native?sessionId=s1&nativeFile=b.ts';
    setWorkspaceOpen(host, false);
    operator = undefined;
    update(host);
    setWorkspaceOpen(host, true);
    assert.equal(params().get('nativeFile'), 'b.ts', `${reopenedBy} offline`);
  }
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
    assert.equal(isWorkspaceShown(host), false);
    setWorkspaceOpen(host, true);
    assert.equal(isWorkspaceShown(host), true);
    setWorkspaceOpen(host, false);
  }
  assert.deepEqual([...stored], before);
});

test('a reconnect without a known owner keeps Workspace as it is', () => {
  const host = visit('s1');
  setWorkspaceOpen(host, true);
  stored.clear();
  operator = undefined;
  update(host);
  operator = ME;
  update(host);
  assert.equal(isWorkspaceShown(host), true);
  operator = 'someone-else';
  update(host);
  assert.equal(isWorkspaceShown(host), false);
});

test('a link within the session opens Workspace, and Back returns to the saved state', () => {
  for (const saved of [false, true]) {
    setWorkspaceOpen(visit('s1'), saved);
    const host = visit('s1');
    for (const [query, expected] of [
      ['&nativeFile=a.ts', true],
      ['', saved],
      ['&nativeDrop=board', true],
      ['', saved],
    ] as const) {
      location.hash = `#native?sessionId=s1${query}`;
      syncWorkspaceWithUrl(host);
      assert.equal(isWorkspaceShown(host), expected, `${saved} ${query}`);
    }
    // Another session's address waits until that session is selected.
    location.hash = '#native?sessionId=s2&nativeFile=a.ts';
    syncWorkspaceWithUrl(host);
    assert.equal(isWorkspaceShown(host), saved);
  }
});

test('leaving a Drop saves nothing and keeps the file the address moved to', () => {
  setWorkspaceOpen(visit('s1'), true);
  const kept = visit('s1', '&nativeDrop=board');
  location.hash = '#native?sessionId=s1&nativeFile=a.ts';
  endWorkspaceDropVisit(kept);
  assert.equal(location.hash, '#native?sessionId=s1&nativeFile=a.ts');
  assert.equal(isWorkspaceShown(kept), true);

  // Nothing left in the address: Workspace stays because it was saved open.
  location.hash = '#native?sessionId=s1';
  endWorkspaceDropVisit(kept);
  assert.equal(isWorkspaceShown(kept), true);

  // From the Drop to a file and then to neither: the visit lasts as long as the address names one.
  const moving = visit('s2', '&nativeDrop=board');
  location.hash = '#native?sessionId=s2&nativeFile=a.ts';
  endWorkspaceDropVisit(moving);
  assert.equal(isWorkspaceShown(moving), true);
  location.hash = '#native?sessionId=s2';
  syncWorkspaceWithUrl(moving);
  assert.equal(isWorkspaceShown(moving), false);

  // Workspace that came up only for the Drop goes with it.
  const host = visit('s2');
  visitWorkspace(host, true);
  assert.equal(isWorkspaceShown(host), true);
  endWorkspaceDropVisit(host);
  assert.deepEqual([isWorkspaceShown(host), isWorkspaceShown(visit('s2'))], [false, false]);
});

test('the address holds the position only while a reload would show another one', () => {
  const host = visit('s1');
  setWorkspaceOpen(host, true);
  assert.equal(params().get('workbench'), null);
  host.workbench.setPosition('top');
  assert.equal(params().get('workbench'), 'top');
  host.workbench.setPosition('closed');
  assert.equal(params().get('workbench'), null);
  // A link that closes it covers what the operator left open.
  host.workbench.setPosition('side');
  const linked = visit('s1', '&workbench=closed');
  assert.equal(linked.workbench.position, 'closed');
  assert.equal(params().get('workbench'), 'closed');
  assert.equal(visit('s1').workbench.position, 'side');
});

test('an item a closed Workspace remembers opens there, not in a second tab', () => {
  const kinds = (host: SessionHost) =>
    host.workbench.tabs.map(({ kind, ref }) => (ref ? `${kind}:${ref}` : kind));
  const files = Object.assign(visit('s1', '&nativeFile=a.ts'), {
    fileLines: new Map<string, number>(),
    renderRoot: { querySelector: () => null },
  });
  setWorkspaceOpen(files, false);
  openInSessionWorkspace(files, 'a.ts', 3, true);
  assert.equal(isWorkspaceShown(files), true);
  assert.deepEqual(kinds(files), ['workspace']);
  openInSessionWorkspace(files, 'b.ts', 1, true);
  assert.deepEqual(kinds(files), ['workspace', 'file:b.ts'], 'another file has a tab of its own');

  const drops = visit('s2', '&nativeDrop=board');
  setWorkspaceOpen(drops, false);
  assert.equal(openDropAlone(drops, 'board', true), false, 'Workspace shows it');
  assert.equal(openDropAlone(drops, 'notes', true), true);
});

test('an item with a tab of its own is not restored in Workspace too', () => {
  const beside = (query: string, close: (host: SessionHost) => void) => {
    const host = Object.assign(visit('s1', query), {
      fileLines: new Map<string, number>(),
      renderRoot: { querySelector: () => null },
    });
    close(host);
    return host;
  };
  const closeTab = (host: SessionHost) => host.workbench.close({ kind: 'workspace', ref: '' });
  const closeOffline = (host: SessionHost) => {
    setWorkspaceOpen(host, false);
    operator = undefined;
    update(host);
  };
  for (const close of [closeTab, closeOffline]) {
    const files = beside('&nativeFile=a.ts', close);
    openInSessionWorkspace(files, 'a.ts', 3, true);
    setWorkspaceOpen(files, true);
    const alone = files.workbench.has({ kind: 'file', ref: 'a.ts' });
    assert.equal([alone, params().get('nativeFile') === 'a.ts'].filter(Boolean).length, 1);

    operator = ME;
    const drops = beside('&nativeDrop=board', close);
    if (!openDropAlone(drops, 'board', true)) setWorkspaceOpen(drops, true);
    setWorkspaceOpen(drops, true);
    const own = drops.workbench.has({ kind: 'drop', ref: 'board' });
    assert.equal([own, params().get('nativeDrop') === 'board'].filter(Boolean).length, 1);
    operator = ME;
  }
});
