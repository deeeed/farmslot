import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { type LaunchMemory, Methods } from '@farmslot/protocol';

import { litBindings, litText } from '../../testing/lit-text.js';

const folder = (nodeId: string, path: string) => ({ nodeId, path });
const LAUNCHED: LaunchMemory = {
  lastNodeId: 'macwork',
  recentFolders: [
    ...['/repo/one', '/repo/two', '~/three', '/repo/four'].map((path) => folder('macwork', path)),
    folder('mini', '/mini/app'),
  ],
};
let memory = LAUNCHED;
let refusal = '';
let remembered: string[][] = [];
let requests: Array<{ method: string; params: unknown }> = [];
let paneIds: string[] = [];

let farm = 'farm';
let nodesRead = true;
let nodesSaved = false;
let nodeNames = ['mini', 'macwork'];
let slots: object[] = [];
let respond: ((nodeId: string) => Promise<void>) | undefined;
let frames: Array<() => void> = [];
let prefsChanged = () => {};

const queries: FixtureQuery[] = [];
class FixtureQuery {
  belongsToWorkspace = true;
  constructor(
    _host: unknown,
    readonly changed: () => void,
  ) {
    queries.push(this);
  }
  get ready() {
    return nodesRead && !nodesSaved;
  }
  get actable() {
    return this.ready;
  }
  get state() {
    if (!nodesRead) return { status: 'loading' };
    const nodes = nodeNames.map((machine) => ({ machine, nodeId: machine, ok: true }));
    const workers = paneIds.map((paneId) => ({ ref: ref('macwork', paneId) }));
    // As read long after any shell here started.
    return { status: 'ready', observedAt: Date.now() + 60_000, data: { nodes, workers } };
  }
  setQuery() {}
  async retry() {
    return this.state;
  }
}
const ref = (nodeId: string, paneId: string) => ({ nodeId, session: 's', paneId, target: paneId });

class FakeInput {}
Object.assign(globalThis, {
  HTMLInputElement: FakeInput,
  cancelAnimationFrame: () => {},
  requestAnimationFrame: (run: () => void) => frames.push(run),
});
mock.module('../terminal/terminal-view.js', { namedExports: {} });
mock.module('../shared/resource-query-controller.js', {
  namedExports: { ResourceQueryController: FixtureQuery },
});
mock.module('../../utils/operator-prefs.js', {
  namedExports: {
    subscribeOperatorPrefs: (changed: () => void) => {
      prefsChanged = changed;
      return () => {};
    },
  },
});
mock.module('../../utils/launch-memory.js', {
  namedExports: {
    readLaunchMemory: () => memory,
    rememberLaunch: async (...launch: string[]) => remembered.push(launch),
  },
});
mock.module('../../utils/keyboard-focus.js', {
  namedExports: { deepActiveElement: () => null, isTyping: () => false },
});
mock.module('../../state.js', { namedExports: { getState: () => ({ fleet: { slots } }) } });
mock.module('../../resource-cache.js', { namedExports: { getResourceWorkspaceKey: () => farm } });
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: { nodeId: string }) => {
        requests.push({ method, params });
        const paneId = `%${requests.length}`;
        await respond?.(params.nodeId);
        if (refusal) throw new Error(refusal);
        return { worker: ref(params.nodeId, paneId), pid: 7 };
      },
    },
  },
});
const { QuickShellDrawer } = await import('./quick-shell-drawer.js');
// Only now: Lit takes a page that has a document for a real one.
Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });

const SECTION = {};
const TERMINAL = { classList: { contains: (name: string) => name === 'xterm' } };
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The drawer without a DOM: what it renders, and which of its elements last got the keyboard. */
function mount() {
  const from = queries.length;
  const drawer = new QuickShellDrawer();
  const [nodes, panes] = queries.slice(from);
  const terminal = { focusTerminal: () => Boolean((focused = 'terminal-view')) };
  let focused = '';
  const view = () => Reflect.get(drawer, 'render').call(drawer);
  Object.defineProperties(drawer, {
    // Rendering into a page is the browser proof's part; here `view` reads the template.
    performUpdate: { value: () => {} },
    updateComplete: { value: Promise.resolve(true) },
    shadowRoot: {
      value: {
        get activeElement() {
          if (focused !== 'terminal-view') return { focused };
          return litText(view()).includes('<terminal-view') ? terminal : null;
        },
      },
    },
    renderRoot: {
      value: {
        querySelector: (selector: string) => {
          if (selector !== 'terminal-view') return { focus: () => (focused = selector) };
          return litText(view()).includes('<terminal-view') ? terminal : null;
        },
      },
    },
  });
  let terminalKey = (_event: object) => {};
  Object.defineProperty(drawer, 'addEventListener', {
    value: (_type: string, listener: typeof terminalKey, capture?: boolean) => {
      if (capture) terminalKey = listener;
    },
  });
  Reflect.get(drawer, 'connectedCallback').call(drawer);
  const nextFrame = () => {
    const due = frames;
    frames = [];
    for (const run of due) run();
  };
  const click = async (value: string) => {
    const press = litChoice(view(), value);
    assert.ok(press, value);
    press();
    await settled();
  };
  const key = async (name: string, from: unknown = {}, shiftKey = false) => {
    let prevented = false;
    Reflect.get(drawer, 'onKeyDown').call(drawer, {
      key: name,
      shiftKey,
      currentTarget: SECTION,
      composedPath: () => [from],
      preventDefault: () => (prevented = true),
      stopPropagation: () => {},
    });
    await settled();
    return prevented;
  };
  /** Enter on the focused button is a click on it. */
  const enter = async () => {
    assert.match(focused, /quick-shell-start/);
    const [start] = litBindings(view(), /quick-shell-start[^>]*@click=$|^\s*@click=$/).slice(-1);
    assert.ok(typeof start === 'function');
    start();
    await settled();
  };
  const show = async (node?: string) => {
    drawer.show(node);
    await settled();
  };
  return {
    ...{ view, click, key, enter, show, nextFrame },
    focused: () => focused,
    focus: (selector: string) => (focused = selector),
    /** A key the terminal handles itself: only a listener on the way in hears it. */
    typeInTerminal: () => terminalKey({ composedPath: () => [TERMINAL] }),
    nodesChanged: () => nodes?.changed(),
    panesChanged: () => panes?.changed(),
  };
}

/** The click of the choice button that carries `value`. */
function litChoice(view: unknown, value: string): (() => void) | undefined {
  const at = litBindings(view, 'data-choice-value=').indexOf(value);
  const clicks = litBindings(view, '@click=').filter((run) =>
    /onSelect\(option\)/.test(String(run)),
  );
  const found = clicks[at];
  return typeof found === 'function' ? () => found() : undefined;
}

const target = (view: unknown) => /quick-shell-target">([^<]*)</.exec(litText(view))?.[1];
const starts = () =>
  requests
    .filter(({ method }) => method === Methods.TMUX_WORKER_CREATE_SESSION)
    .map(({ params }) => params);

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  memory = LAUNCHED;
  refusal = '';
  remembered = [];
  requests = [];
  paneIds = [];
  farm = 'farm';
  nodesRead = true;
  nodesSaved = false;
  nodeNames = ['mini', 'macwork'];
  slots = [];
  respond = undefined;
  frames = [];
});

test('it opens on the last node and folder, and Enter starts a shell there', async () => {
  const quick = mount();
  await quick.show();
  assert.equal(target(quick.view()), 'macwork · /repo/one');
  assert.deepEqual(litBindings(quick.view(), 'data-choice-value='), [
    ...['mini', 'macwork'],
    ...['/repo/one', '/repo/two', '~/three'],
  ]);
  assert.deepEqual(litBindings(quick.view(), 'aria-pressed='), [
    ...['false', 'true'],
    ...['true', 'false', 'false'],
  ]);
  assert.doesNotMatch(litText(quick.view()), /<(sleek-)?select/);
  assert.deepEqual(starts(), [], 'opening starts nothing');

  await quick.enter();
  assert.deepEqual(starts(), [{ nodeId: 'macwork', cwd: '/repo/one' }]);
  assert.deepEqual(remembered, [['macwork', '/repo/one']]);
  assert.match(litText(quick.view()), /Opening shell/);
  quick.nextFrame();
  assert.match(quick.focused(), /quick-shell-start/, 'no terminal to focus yet');
  paneIds = ['%1'];
  quick.nextFrame();
  assert.equal(quick.focused(), 'terminal-view');
});

test('one press switches node or folder and leaves Enter on Start shell', async () => {
  const quick = mount();
  await quick.show();
  await quick.click('mini');
  assert.equal(target(quick.view()), 'mini · /mini/app');
  assert.match(quick.focused(), /quick-shell-start/);
  await quick.key('ArrowRight');
  await quick.key('3');
  assert.equal(target(quick.view()), 'macwork · ~/three');
  await quick.key('ArrowUp');
  await quick.enter();
  assert.deepEqual(starts(), [{ nodeId: 'macwork', cwd: '/repo/two' }]);
});

test('a running shell comes back, and another folder starts beside it', async () => {
  const quick = mount();
  await quick.show();
  await quick.enter();
  paneIds = ['%1'];
  assert.equal(await quick.key('Escape'), true);
  assert.equal(litText(quick.view()), '');
  await quick.show();
  assert.match(litText(quick.view()), /<terminal-view/);
  assert.equal(starts().length, 1);
  assert.equal(await quick.key('2', TERMINAL), false, 'the shell keeps its keys');
  assert.equal(await quick.key('Escape', TERMINAL), false);
  assert.equal(await quick.key('Escape', TERMINAL, true), true, 'Shift+Escape leaves it');
  await quick.key('2');
  await quick.enter();
  assert.deepEqual(starts().at(-1), { nodeId: 'macwork', cwd: '/repo/two' });
  await quick.key('1');
  assert.match(litText(quick.view()), /<terminal-view/, 'the first shell is still there');
  assert.equal(starts().length, 2);
});

test('a typed folder starts on Enter, and a path that cannot be one does not', async () => {
  const quick = mount();
  await quick.show();
  const field = Object.assign(new FakeInput(), { value: 'relative' });
  const type = (value: string) => {
    field.value = value;
    const [input] = litBindings(quick.view(), '@input=');
    assert.ok(typeof input === 'function');
    input({ target: field });
  };
  type('relative');
  await quick.key('Enter', field);
  assert.match(litText(quick.view()), /must be an absolute path/);
  assert.deepEqual(starts(), []);
  type('/other/repo/');
  await quick.key('Enter', field);
  assert.deepEqual(starts(), [{ nodeId: 'macwork', cwd: '/other/repo' }]);
});

test('a refused start says why, remembers nothing and can be tried again', async () => {
  const quick = mount();
  refusal = 'No such folder';
  await quick.show();
  await quick.enter();
  assert.match(litText(quick.view()), /No such folder[\s\S]*Start shell/);
  assert.deepEqual(remembered, []);
  refusal = '';
  await quick.enter();
  assert.equal(remembered.length, 1);
});

test('`> node` opens its shell at once, and a name it cannot match starts nothing', async () => {
  const quick = mount();
  await quick.show('mini');
  assert.deepEqual(starts(), [{ nodeId: 'mini', cwd: '/mini/app' }]);
  await quick.show('gamma');
  assert.match(litText(quick.view()), /No connected node is named/);
  assert.equal(starts().length, 1);
});

test('nothing remembered means the first node and its home folder', async () => {
  memory = { lastNodeId: '', recentFolders: [] };
  const quick = mount();
  await quick.show();
  assert.equal(target(quick.view()), 'mini · ~');
});

test('the page never gets the numbers and arrows, even one that picks nothing', async () => {
  memory = { lastNodeId: '', recentFolders: [] };
  const quick = mount();
  await quick.show();
  for (const key of ['2', '5', 'ArrowDown']) assert.equal(await quick.key(key), true, key);
  assert.equal(await quick.key('j'), false);
  assert.equal(target(quick.view()), 'mini · ~');
});

test('Enter before the nodes are read starts once they are', async () => {
  nodesRead = false;
  const quick = mount();
  await quick.show();
  assert.equal(await quick.key('Enter', SECTION), true);
  assert.deepEqual(starts(), []);
  nodesRead = true;
  quick.nodesChanged();
  await settled();
  assert.deepEqual(starts(), [{ nodeId: 'macwork', cwd: '/repo/one' }]);
});

test('preferences that load late move the choice, until the operator makes one', async () => {
  const quick = mount();
  await quick.show();
  await quick.enter();
  paneIds = ['%1'];
  await quick.key('Escape');
  await quick.show();
  assert.match(litText(quick.view()), /<terminal-view/);
  memory = { ...LAUNCHED, lastNodeId: 'mini' };
  prefsChanged();
  await settled();
  assert.equal(target(quick.view()), 'mini · /mini/app');
  await quick.key('ArrowLeft');
  memory = { ...LAUNCHED, lastNodeId: 'mini' };
  prefsChanged();
  assert.match(litText(quick.view()), /<terminal-view/, 'the chosen shell stays');
});

test('a start answered late changes nothing in what the drawer shows now', async () => {
  let refuse = () => {};
  respond = (nodeId) =>
    nodeId === 'mini'
      ? Promise.resolve()
      : new Promise((_, reject) => (refuse = () => reject(new Error('macwork is slow'))));
  const quick = mount();
  await quick.show();
  await quick.enter();
  await quick.key('Escape');
  await quick.show('mini');
  assert.deepEqual(starts().at(-1), { nodeId: 'mini', cwd: '/mini/app' });
  refuse();
  await settled();
  assert.doesNotMatch(litText(quick.view()), /macwork is slow/);
});

test('another farm keeps no node or folder chosen in this one', async () => {
  const quick = mount();
  await quick.show();
  await quick.key('3');
  farm = 'other farm';
  memory = { lastNodeId: 'mini', recentFolders: [] };
  prefsChanged();
  await settled();
  assert.equal(target(quick.view()), 'mini · ~');
});

test('a shell that ends gives its keyboard to Start shell, and takes none from a typed folder', async () => {
  for (const at of ['terminal-view', 'input']) {
    paneIds = [];
    requests = [];
    const quick = mount();
    await quick.show();
    await quick.enter();
    paneIds = ['%1'];
    quick.nextFrame();
    quick.focus(at);
    paneIds = [];
    quick.panesChanged();
    await settled();
    assert.match(litText(quick.view()), /does not list this shell/);
    assert.match(quick.focused(), at === 'input' ? /^input$/ : /quick-shell-start/);
  }
});

test('typing in a shell that came back keeps it, whatever loads later', async () => {
  const quick = mount();
  await quick.show();
  await quick.enter();
  paneIds = ['%1'];
  await quick.key('Escape');
  await quick.show();
  quick.typeInTerminal();
  memory = { ...LAUNCHED, lastNodeId: 'mini' };
  prefsChanged();
  assert.match(litText(quick.view()), /<terminal-view/);
});

test('only connected nodes are offered, the gateway’s own first', async () => {
  memory = { lastNodeId: '', recentFolders: [] };
  slots = [{ machine: 'macwork', health: { ssh: 'LOCAL' } }];
  const quick = mount();
  await quick.show();
  assert.equal(target(quick.view()), 'macwork · ~');
  nodeNames = ['mini'];
  quick.nodesChanged();
  assert.equal(target(quick.view()), 'mini · ~');
});

test('part of a node name waits for the current list', async () => {
  nodesSaved = true;
  nodeNames = ['macwork'];
  const quick = mount();
  await quick.show('mac');
  assert.match(litText(quick.view()), /Reading nodes/);
  nodesSaved = false;
  nodeNames = ['macwork', 'mac'];
  quick.nodesChanged();
  await settled();
  assert.deepEqual(starts(), [{ nodeId: 'mac', cwd: '~' }]);
});

test('Enter that waits for the nodes never starts a folder typed after it', async () => {
  nodesSaved = true;
  const quick = mount();
  await quick.show();
  await quick.enter();
  const [input] = litBindings(quick.view(), '@input=');
  const [change] = litBindings(quick.view(), '@change=');
  assert.ok(typeof input === 'function' && typeof change === 'function');
  input({ target: Object.assign(new FakeInput(), { value: '/typed/later' }) });
  change();
  nodesSaved = false;
  quick.nodesChanged();
  await settled();
  assert.equal(target(quick.view()), 'macwork · /typed/later');
  assert.deepEqual(starts(), []);
});
