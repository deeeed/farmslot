import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  EMPTY_LAUNCH_MEMORY,
  type LaunchMemory,
  Methods,
  type NodesListResult,
  type TmuxWorkerRef,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import { litBindings, litText } from '../../testing/lit-text.js';

const filters = { projects: [] as string[], machines: [] as string[] };
let workspace = 'workspace-a';
let respond = async () => ({ worker, pid: 123 });
const calls: Array<{ method: string; params: unknown }> = [];
const worker: TmuxWorkerRef = {
  nodeId: 'mini',
  session: 'cc-terminal-unique',
  paneId: '%7',
  target: '%7',
};
let fixtureNodes = [
  { machine: 'mini', pid: 1, connectedAt: 'now' },
  { machine: 'macpro', pid: 2, connectedAt: 'now' },
];
class FixtureQuery {
  belongsToWorkspace = true;
  get state(): ResourceQueryState<NodesListResult> {
    return {
      status: 'ready',
      data: {
        nodes: fixtureNodes,
        gatewayProtocolVersion: 'test',
      },
    };
  }
  setQuery() {}
}
mock.module('../shared/resource-query-controller.js', {
  namedExports: {
    ResourceQueryController: FixtureQuery,
    canActOn: (state: ResourceQueryState<unknown>) => state.status === 'ready',
  },
});
mock.module('../chat/native-session-view.js', { namedExports: {} });
let memory: LaunchMemory = EMPTY_LAUNCH_MEMORY;
const remembered: Array<[string, string]> = [];
mock.module('../../utils/operator-prefs.js', {
  namedExports: { subscribeOperatorPrefs: () => () => {} },
});
mock.module('../../utils/launch-memory.js', {
  namedExports: {
    launchNodeId: (id: string) => (id === 'local' ? 'macpro' : id),
    readLaunchMemory: () => memory,
    rememberLaunch: async (nodeId: string, path: string) => remembered.push([nodeId, path]),
  },
});
mock.module('../../state.js', {
  namedExports: { getState: () => ({ globalFilters: filters }), subscribe: () => () => {} },
});
mock.module('../../resource-cache.js', {
  namedExports: { getResourceWorkspaceKey: () => workspace },
});
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      resourceConnectionId: 1,
      request: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return respond();
      },
    },
  },
});
Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#terminal' } });
const { TerminalLaunchView } = await import('./terminal-launch-view.js');

test('new native sessions mount the shipped launcher and preserve the route/session target', () => {
  const view = new TerminalLaunchView();
  view.selection = 'view=new&transport=native&executionNodeId=mini&sessionId=native-existing';
  const rendered = Reflect.get(view, 'render').call(view);
  const renderedText = litText(rendered);
  assert.match(renderedText, /native-session-view/);
  assert.match(renderedText, /<svg[\s\S]*Chat/);
  assert.match(renderedText, /CLI Terminal/);
  assert.doesNotMatch(renderedText, /Start terminal/);
  assert(litBindings(rendered, '.initialSessionId=').includes('native-existing'));
  assert(litBindings(rendered, '.initialExecutionNodeId=').includes('mini'));
});
test('a regular launch sends only its chosen machine then opens the existing terminal viewer URL', async () => {
  calls.length = 0;
  filters.machines = [];
  const view = new TerminalLaunchView();
  Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
  view.selection = 'view=new&transport=tmux&executionNodeId=mini';
  await Reflect.get(view, 'createTerminal').call(view);
  assert.deepEqual(calls, [
    { method: Methods.TMUX_WORKER_CREATE_SESSION, params: { nodeId: 'mini' } },
  ]);
  assert.match(location.hash, /^#terminal\?worker=/);
  assert.deepEqual(
    JSON.parse(new URLSearchParams(location.hash.split('?')[1]).get('worker')!),
    worker,
  );
});
test('unavailable or globally filtered URL targets stay selected, explain why, and never create elsewhere', async () => {
  calls.length = 0;
  const view = new TerminalLaunchView();
  view.selection = 'view=new&transport=tmux&executionNodeId=offline-node';
  await Reflect.get(view, 'createTerminal').call(view);
  assert.match(litText(Reflect.get(view, 'render').call(view)), /not connected/);
  assert.equal(Reflect.get(view, 'machine'), 'offline-node');
  view.selection = 'view=new&transport=tmux&executionNodeId=mini';
  filters.machines = ['macpro'];
  await Reflect.get(view, 'createTerminal').call(view);
  assert.match(litText(Reflect.get(view, 'render').call(view)), /outside the Machines filter/);
  assert.equal(Reflect.get(view, 'machine'), 'mini');
  assert.equal(calls.length, 0);
  filters.machines = [];
});

test('switching launch type retains the machine selected by the nested native launcher in the live URL', () => {
  const view = new TerminalLaunchView();
  view.selection = 'view=new&transport=native&executionNodeId=mini';
  location.hash =
    '#terminal?view=new&transport=native&executionNodeId=macpro&cwd=%2FUsers%2Fmacpro%2Fwork&custom=true';
  Reflect.get(view, 'navigate').call(view, 'tmux');
  let params = new URLSearchParams(location.hash.split('?')[1]);
  assert.equal(params.get('executionNodeId'), 'macpro');
  assert.equal(params.get('cwd'), '/Users/macpro/work');
  Reflect.get(view, 'navigate').call(view, 'tmux', 'mini');
  params = new URLSearchParams(location.hash.split('?')[1]);
  assert.equal(params.get('executionNodeId'), 'mini');
  assert.equal(params.has('cwd'), false);
  assert.equal(params.has('custom'), false);
});

for (const change of ['disconnect', 'workspace', 'route'] as const)
  test(`a late terminal response cannot navigate after ${change}`, async () => {
    const view = new TerminalLaunchView();
    view.selection = 'view=new&transport=tmux&executionNodeId=mini';
    Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
    let release!: (value: { worker: TmuxWorkerRef; pid: number }) => void;
    const held = new Promise<{ worker: TmuxWorkerRef; pid: number }>((resolve) => {
      release = resolve;
    });
    respond = () => held;
    workspace = 'workspace-a';
    location.hash = '#terminal?view=new&transport=tmux';
    const pending = Reflect.get(view, 'createTerminal').call(view);
    if (change === 'disconnect')
      Object.defineProperty(view, 'isConnected', { configurable: true, value: false });
    else if (change === 'workspace') workspace = 'workspace-b';
    if (change === 'route') location.hash = '#fleet';
    const expected = location.hash;
    release({ worker, pid: 123 });
    try {
      await pending;
      assert.equal(location.hash, expected);
    } finally {
      respond = async () => ({ worker, pid: 123 });
      workspace = 'workspace-a';
    }
  });

test('single-machine tmux launch hides the redundant machine picker while keeping launch functional', async () => {
  const originalNodes = fixtureNodes;
  fixtureNodes = [{ machine: 'mini', pid: 1, connectedAt: 'now' }];
  calls.length = 0;
  filters.machines = [];
  try {
    const view = new TerminalLaunchView();
    Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
    view.selection = 'view=new&transport=tmux';
    const rendered = litText(Reflect.get(view, 'render').call(view));
    assert.doesNotMatch(rendered, /aria-label="Machine"/);
    assert.match(rendered, /terminal-launch-machine-meta/);
    assert.match(rendered, /mini/);

    await Reflect.get(view, 'createTerminal').call(view);
    assert.deepEqual(calls, [
      { method: Methods.TMUX_WORKER_CREATE_SESSION, params: { nodeId: 'mini' } },
    ]);

    // When the URL targets an unavailable machine, keep the picker visible to allow recovery.
    view.selection = 'view=new&transport=tmux&executionNodeId=offline-node';
    const offlineRendered = litText(Reflect.get(view, 'render').call(view));
    assert.match(offlineRendered, /aria-label="Machine"/);
    assert.doesNotMatch(offlineRendered, /terminal-launch-machine-meta/);
  } finally {
    fixtureNodes = originalNodes;
  }
});

test('multi-machine tmux launch shows the machine picker', () => {
  filters.machines = [];
  const view = new TerminalLaunchView();
  view.selection = 'view=new&transport=tmux';
  const rendered = litText(Reflect.get(view, 'render').call(view));
  assert.match(rendered, /aria-label="Machine"/);
  assert.doesNotMatch(rendered, /terminal-launch-machine-meta/);
});

test('a CLI terminal starts in the folder of the address or the one just typed', async () => {
  calls.length = 0;
  filters.machines = [];
  const view = new TerminalLaunchView();
  Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
  view.selection = 'view=new&transport=tmux&executionNodeId=mini&cwd=%2Fsrv%2Fapp';
  const field = Reflect.get(view, 'render').call(view);
  assert.match(litText(field), /data-testid="terminal-launch-cwd"/);
  assert(litBindings(field, '.value=').includes('/srv/app'));
  await Reflect.get(view, 'createTerminal').call(view);

  location.hash =
    '#terminal?view=new&transport=tmux&executionNodeId=mini&cwd=%2Fsrv%2Fapp&custom=1';
  Reflect.set(view, 'cwdDraft', ' ~/other ');
  Reflect.get(view, 'recordCwd').call(view);
  const params = new URLSearchParams(location.hash.split('?')[1]);
  assert.deepEqual([params.get('cwd'), params.has('custom')], ['~/other', false]);
  await Reflect.get(view, 'createTerminal').call(view);
  Reflect.set(view, 'cwdDraft', ' ');
  await Reflect.get(view, 'createTerminal').call(view);
  assert.deepEqual(
    calls.map(({ params: sent }) => sent),
    [{ nodeId: 'mini', cwd: '/srv/app' }, { nodeId: 'mini', cwd: '~/other' }, { nodeId: 'mini' }],
  );
});

test('a refused folder is explained without suggesting a terminal may exist', async () => {
  const view = new TerminalLaunchView();
  view.selection = 'view=new&transport=tmux&executionNodeId=mini&cwd=%2Fgone';
  const failures = [
    Object.assign(new Error('Working directory does not exist: /gone'), { code: 'INVALID_PARAMS' }),
    new Error('timed out'),
  ];
  const shown: string[] = [];
  try {
    for (const failure of failures) {
      respond = () => Promise.reject(failure);
      await Reflect.get(view, 'createTerminal').call(view);
      shown.push(Reflect.get(view, 'error'));
    }
  } finally {
    respond = async () => ({ worker, pid: 123 });
  }
  assert.equal(shown[0], 'Working directory does not exist: /gone');
  assert.match(shown[1]!, /timed out\. Check the session list/);
});

/** What the form would launch: the pressed machine and the folder in the field. */
function shown(selection: string) {
  const view = new TerminalLaunchView();
  view.selection = selection;
  const rendered = Reflect.get(view, 'render').call(view);
  return {
    view,
    text: litText(rendered),
    machine: Reflect.get(view, 'machine'),
    cwd: Reflect.get(view, 'shownCwd'),
  };
}
const folder = (nodeId: string, path: string) => ({ nodeId, path });

test('the form starts on the last machine and folder, and never on a machine that is gone', () => {
  filters.machines = [];
  memory = {
    lastNodeId: 'macpro',
    recentFolders: [folder('macpro', '/pro/app'), folder('mini', '~'), folder('mini', '/mini/app')],
  };
  try {
    const last = shown('view=new&transport=tmux');
    assert.deepEqual([last.machine, last.cwd], ['macpro', '/pro/app']);
    assert.match(last.text, /terminal-launch-recent[\s\S]*\/pro\/app[\s\S]*\/mini\/app/);

    const other = shown('view=new&transport=tmux&executionNodeId=mini');
    assert.deepEqual([other.machine, other.cwd], ['mini', '~']);
    const local = shown('view=new&transport=tmux&executionNodeId=local');
    assert.equal(local.machine, 'macpro');
    const addressed = shown('view=new&transport=tmux&cwd=%2Fsrv');
    assert.equal(addressed.cwd, '/srv');

    memory = { ...memory, lastNodeId: 'retired' };
    assert.equal(shown('view=new&transport=tmux').machine, 'mini');
    memory = { ...memory, lastNodeId: 'macpro' };
    filters.machines = ['mini'];
    assert.equal(shown('view=new&transport=tmux').machine, 'mini');
  } finally {
    memory = EMPTY_LAUNCH_MEMORY;
    filters.machines = [];
  }
});

test('picking the machine already shown keeps the folder; emptying the field means home', () => {
  memory = { lastNodeId: 'mini', recentFolders: [folder('mini', '/mini/app')] };
  try {
    location.hash = '#terminal?view=new&transport=tmux&cwd=%2Fsrv';
    const { view } = shown('view=new&transport=tmux&cwd=%2Fsrv');
    Reflect.get(view, 'navigate').call(view, 'tmux', 'mini');
    assert.equal(new URLSearchParams(location.hash.split('?')[1]).get('cwd'), '/srv');
    Reflect.set(view, 'cwdDraft', '');
    Reflect.get(view, 'recordCwd').call(view);
    assert.equal(new URLSearchParams(location.hash.split('?')[1]).get('cwd'), '~');
    Reflect.get(view, 'navigate').call(view, 'native');
    const params = new URLSearchParams(location.hash.split('?')[1]);
    assert.deepEqual([params.get('custom'), params.get('executionNodeId')], ['true', 'mini']);

    location.hash = '#terminal?view=new&transport=tmux';
    Reflect.get(view, 'navigate').call(view, 'native');
    const bare = new URLSearchParams(location.hash.split('?')[1]);
    assert.deepEqual([bare.has('executionNodeId'), bare.has('custom')], [false, false]);

    // Clicking the machine already shown is a choice too, and Chat gets it.
    location.hash = '#terminal?view=new&transport=tmux';
    Reflect.get(view, 'navigate').call(view, 'tmux', 'mini');
    Reflect.get(view, 'navigate').call(view, 'native');
    const clicked = new URLSearchParams(location.hash.split('?')[1]);
    assert.deepEqual([clicked.get('executionNodeId'), clicked.has('cwd')], ['mini', false]);

    // A Chat workspace that comes back from CLI Terminal untouched is still that workspace.
    const workspaceChat = 'executionNodeId=local&cwd=%2Frepo&custom=false';
    location.hash = `#terminal?view=new&transport=native&${workspaceChat}`;
    Reflect.get(view, 'navigate').call(view, 'tmux');
    Reflect.get(view, 'navigate').call(view, 'native');
    assert.match(location.hash, new RegExp(workspaceChat));

    location.hash = '#terminal?view=new&transport=tmux&cwd=%2Fsrv';
    Reflect.get(view, 'navigate').call(view, 'native');
    const withFolder = new URLSearchParams(location.hash.split('?')[1]);
    assert.equal(withFolder.get('executionNodeId'), 'mini');

    // `local` in the address is the machine shown as macpro.
    location.hash = '#terminal?view=new&transport=tmux&executionNodeId=local&cwd=%2Fsrv';
    Reflect.get(view, 'navigate').call(view, 'tmux', 'macpro');
    assert.equal(new URLSearchParams(location.hash.split('?')[1]).get('cwd'), '/srv');
  } finally {
    memory = EMPTY_LAUNCH_MEMORY;
  }
});

test('only a terminal that started is remembered', async () => {
  remembered.length = 0;
  const { view } = shown('view=new&transport=tmux&executionNodeId=mini&cwd=%2Fsrv%2Fapp');
  Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
  respond = () => Promise.reject(new Error('no'));
  await Reflect.get(view, 'createTerminal').call(view);
  assert.deepEqual(remembered, []);
  respond = async () => ({ worker, pid: 123 });
  await Reflect.get(view, 'createTerminal').call(view);
  Reflect.set(view, 'cwdDraft', '');
  await Reflect.get(view, 'createTerminal').call(view);
  assert.deepEqual(remembered, [
    ['mini', '/srv/app'],
    ['mini', '~'],
  ]);
});
