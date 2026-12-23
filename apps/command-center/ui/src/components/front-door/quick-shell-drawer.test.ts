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

class FixtureQuery {
  get state() {
    const nodes = ['mini', 'macwork'].map((machine) => ({ machine, nodeId: machine, ok: true }));
    const workers = paneIds.map((paneId) => ({ ref: ref('macwork', paneId) }));
    return { status: 'ready', observedAt: Date.now(), data: { nodes, workers } };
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
  requestAnimationFrame: () => 0,
});
mock.module('../terminal/terminal-view.js', { namedExports: {} });
mock.module('../shared/resource-query-controller.js', {
  namedExports: { ResourceQueryController: FixtureQuery },
});
mock.module('../../utils/operator-prefs.js', {
  namedExports: { subscribeOperatorPrefs: () => () => {} },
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
mock.module('../../state.js', { namedExports: { getState: () => ({}) } });
mock.module('../../resource-cache.js', { namedExports: { getResourceWorkspaceKey: () => 'farm' } });
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: async (method: string, params: { nodeId: string }) => {
        requests.push({ method, params });
        if (refusal) throw new Error(refusal);
        return { worker: ref(params.nodeId, `%${requests.length}`), pid: 7 };
      },
    },
  },
});
const { QuickShellDrawer } = await import('./quick-shell-drawer.js');
// Only now: Lit takes a page that has a document for a real one.
Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });

const settled = () => new Promise((resolve) => setImmediate(resolve));

/** The drawer without a DOM: what it renders, and which of its elements last got the keyboard. */
function mount() {
  const drawer = new QuickShellDrawer();
  let focused = '';
  Object.defineProperties(drawer, {
    updateComplete: { value: Promise.resolve(true) },
    renderRoot: {
      value: {
        querySelector: (selector: string) => ({
          focus: () => (focused = selector),
          focusTerminal: () => Boolean((focused = selector)),
        }),
      },
    },
  });
  const view = () => Reflect.get(drawer, 'render').call(drawer);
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
    const start = litBindings(view(), '@click=').find((run) => /launch/.test(String(run)));
    assert.ok(typeof start === 'function');
    start();
    await settled();
  };
  const show = async (node?: string) => {
    drawer.show(node);
    await settled();
  };
  return { drawer, view, click, key, enter, show, focused: () => focused };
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
  paneIds = ['%1'];
  assert.match(litText(quick.view()), /<terminal-view/);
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
  const terminal = { classList: { contains: (name: string) => name === 'xterm' } };
  assert.equal(await quick.key('2', terminal), false, 'the shell keeps its keys');
  assert.equal(await quick.key('Escape', terminal), false);
  assert.equal(await quick.key('Escape', terminal, true), true, 'Shift+Escape leaves it');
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
