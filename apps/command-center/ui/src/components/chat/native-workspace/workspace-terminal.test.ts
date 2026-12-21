import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  Methods,
  SESSION_TMUX_LINK_CAP,
  sessionTmuxLinkKey,
  type SessionTmuxLinkView,
  type TmuxWorkerSummary,
} from '@farmslot/protocol';

import { litBinding, litBindings, litButtonClick, litText } from '../../../testing/lit-text.js';

// Notices and discovery wait on timers that would keep the test process alive.
mock.timers.enable({ apis: ['setTimeout'] });
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
let respond: (method: string) => unknown = () => ({});
const gateway = {
  resourceConnectionId: 1,
  connectionState: 'connected',
  isGlobalAdmin: true,
  request: async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    return respond(method);
  },
};
let links: SessionTmuxLinkView[] = [];
let workers: TmuxWorkerSummary[] = [];
let elsewhere: TmuxWorkerSummary[] = [];
let localSlots = [{ machine: 'host', health: { ssh: 'LOCAL' } }];
let queries = 0;
const retried: string[] = [];
const asked: Record<string, string | undefined> = {};
class FixtureQuery {
  /** The element makes its reads in this order. */
  private readonly name = ['links', 'machine', 'farm'][queries++ % 3]!;
  actable = true;
  get state() {
    const data = {
      links: { detail: { tmuxLinks: links } },
      machine: { workers, nodes: [{ nodeId: 'host', ok: true }] },
      // As the gateway answers: a machine that is not connected has no row at all.
      farm: {
        workers: elsewhere,
        nodes: elsewhere.map(({ ref }) => ({ nodeId: ref.nodeId, ok: true })),
      },
    }[this.name];
    return { status: 'ready', data };
  }
  setQuery(query?: unknown) {
    asked[this.name] = JSON.stringify(query);
  }
  async retry() {
    retried.push(this.name);
  }
  async requireFresh() {
    return { workers };
  }
}
mock.module('../../shared/resource-query-controller.js', {
  namedExports: { ResourceQueryController: FixtureQuery },
});
mock.module('../../../gateway-client.js', { namedExports: { gateway } });
mock.module('../../../state.js', {
  namedExports: {
    getState: () => ({ fleet: { slots: localSlots } }),
    subscribe: () => () => {},
  },
});
mock.module('../../../resource-cache.js', {
  namedExports: { getResourceWorkspaceKey: () => 'farm' },
});
mock.module('../../../utils/clipboard.js', {
  namedExports: { copyTextToClipboard: async (text: string) => void copied.push(text) },
});
const copied: string[] = [];
const { attachablePanes, linkedPane, tmuxCommandTarget, tmuxPaneLink } =
  await import('./workspace-terminal-model.js');
const { WorkspaceTerminal } = await import('./workspace-terminal.js');

function pane(session: string, id: number, extra: Partial<TmuxWorkerSummary> = {}) {
  const paneId = `%${id}`;
  return {
    ref: { nodeId: 'host', session, window: '0', pane: '0', paneId, target: paneId },
    pid: 1000 + id,
    canEndSession: true,
    dead: false,
    status: { label: 'x', source: 'tmux', confidence: 'medium' },
    ...extra,
  } as TmuxWorkerSummary;
}
function link(worker: TmuxWorkerSummary): SessionTmuxLinkView {
  const { ref } = worker;
  return {
    executionNodeId: ref.nodeId,
    tmuxSession: ref.session,
    pane: ref.paneId,
    role: 'other',
    source: 'manual',
    attachedAt: '2026-01-01T00:00:00Z',
    liveness: 'live',
  };
}
function mount() {
  const view = new WorkspaceTerminal();
  Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
  view.sessionId = 'chat-1';
  view.executionNodeId = 'local';
  view.sessionCwd = '/work/app';
  view.disableUrlSync = true;
  return view;
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function press(view: ReturnType<typeof mount>, testId: string) {
  const click = litButtonClick(view.render(), testId);
  assert(click, `${testId} is offered`);
  click();
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  copied.length = 0;
  links = [];
  workers = [];
  elsewhere = [];
  retried.length = 0;
  localSlots = [{ machine: 'host', health: { ssh: 'LOCAL' } }];
  respond = () => ({});
  gateway.isGlobalAdmin = true;
});

test('a link finds its own running pane, and the picker offers the rest, nearest folder first', () => {
  const linked = pane('dev', 1);
  const dead = pane('old', 2, { dead: true });
  const far = pane('far', 3, { cwd: '/elsewhere', command: 'zsh' });
  const near = pane('near', 4, { cwd: '/work/app/ui', command: 'vim' });
  const remote = pane('far', 5);
  remote.ref.nodeId = 'mini';
  const all = [linked, dead, far, near, remote];
  assert.equal(linkedPane(link(linked), all), linked);
  assert.equal(linkedPane(link(dead), all), undefined);
  assert.equal(linkedPane({ ...link(linked), executionNodeId: 'mini' }, all), undefined);
  const offered = (filter: string) =>
    attachablePanes(all, [link(linked)], { nodeId: 'host', cwd: '/work/app', filter });
  assert.deepEqual(offered(''), [near, far]);
  assert.deepEqual(offered('ELSE zsh'), [far]);
});

test('Start opens a terminal in the chat folder on its machine, links it and attaches once it is listed', async () => {
  const { ref, pid } = pane('cc-terminal-1', 7);
  respond = (method) => {
    if (method === Methods.TMUX_WORKER_CREATE_SESSION) return { worker: ref, pid };
    links = [link(pane('cc-terminal-1', 7))];
    return {};
  };
  const view = mount();
  assert.match(litText(view.render()), /No tmux pane is linked/);
  await press(view, 'workspace-terminal-start');
  assert.deepEqual(calls, [
    {
      method: Methods.TMUX_WORKER_CREATE_SESSION,
      params: { nodeId: 'host', cwd: '/work/app' },
    },
    {
      method: Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE,
      params: {
        sessionId: 'chat-1',
        executionNodeId: 'local',
        add: [tmuxPaneLink(ref, 'shell')],
      },
    },
  ]);
  assert.equal(view.activeKey, sessionTmuxLinkKey(links[0]!));
  // The gateway refuses a pane its inventory does not list yet, so nothing attaches before that.
  assert.match(litText(view.render()), /cc-terminal-1:0\.0[^]*Opening the new terminal/);
  assert.equal(litBinding(view.render(), '.workerRefJson='), undefined);
  workers = [pane('cc-terminal-1', 7)];
  assert.equal(
    litBinding(view.render(), '.workerRefJson='),
    JSON.stringify({ nodeId: 'host', session: 'cc-terminal-1', target: '%7' }),
  );
  // Listed once, it is a pane like any other: when its shell exits it is gone, not opening.
  Reflect.get(view, 'willUpdate').call(view, new Map());
  workers = [];
  assert.match(litText(view.render()), /This pane is not running/);
  assert.doesNotMatch(litText(view.render()), /workspace-terminal-send/);
});

test('a terminal that starts after the reader moved to another chat is not linked to it', async () => {
  let release!: (value: unknown) => void;
  respond = () => new Promise((resolve) => (release = resolve));
  const view = mount();
  await press(view, 'workspace-terminal-start');
  view.sessionId = 'chat-2';
  release({ worker: pane('cc-terminal-1', 7).ref, pid: 1 });
  await settle();
  assert.equal(calls.length, 1);
});

test('a started terminal that cannot be linked is named, so it can be attached', async () => {
  respond = (method) => {
    if (method === Methods.TMUX_WORKER_CREATE_SESSION)
      return { worker: pane('cc-terminal-1', 7).ref, pid: 1 };
    throw new Error('offline');
  };
  const view = mount();
  await press(view, 'workspace-terminal-start');
  assert.equal(Reflect.get(view, 'started').size, 0, 'nothing is left waiting');
  assert.match(
    litText(view.render()),
    /Started cc-terminal-1:0\.0, but could not link it: offline\. Use Attach existing/,
  );
});

test('Unlink only removes the link; End tmux asks first and rechecks the process', async () => {
  const worker = pane('dev', 1);
  workers = [worker];
  links = [link(worker)];
  const view = mount();
  await press(view, 'workspace-terminal-unlink');
  assert.deepEqual(
    calls.map(({ method, params }) => [method, params.remove]),
    [
      [
        Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE,
        [{ executionNodeId: 'host', tmuxSession: 'dev', window: undefined, pane: '%1' }],
      ],
    ],
  );
  assert.match(litText(view.render()), /keeps running/);

  calls.length = 0;
  let agreed = false;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { confirm: () => agreed },
  });
  try {
    await press(view, 'workspace-terminal-end');
    assert.equal(calls.length, 0, 'declined');
    agreed = true;
    const end = litButtonClick(view.render(), 'workspace-terminal-end')!;
    workers = [{ ...worker, pid: 9999 }];
    end();
    await settle();
    assert.equal(calls.length, 0, 'the pane now runs another process');
    assert.match(litText(view.render()), /The session changed/);
    workers = [worker];
    await press(view, 'workspace-terminal-end');
    assert.deepEqual(calls[0], {
      method: Methods.TMUX_WORKER_END_SESSION,
      params: { worker: worker.ref, expectedPid: 1001 },
    });
    assert.equal(calls[1]!.method, Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a pane owned by a slot can be followed but not ended', () => {
  workers = [pane('slot-1', 1, { canEndSession: false })];
  links = [link(workers[0]!)];
  const text = litText(mount().render());
  assert.match(text, /workspace-terminal-unlink/);
  assert.doesNotMatch(text, /workspace-terminal-end/);
});

test('the target is copied for tmux -t, and sending it is one chat message', async () => {
  workers = [pane('dev', 1)];
  links = [link(workers[0]!)];
  const view = mount();
  await press(view, 'workspace-terminal-copy');
  assert.deepEqual(copied, ['%1'], 'the id survives a pane reorder');
  const { paneId: _id, ...unnamed } = workers[0]!.ref;
  assert.equal(tmuxCommandTarget(unnamed), 'dev:0.0', 'only a pane without an id uses its indexes');
  await press(view, 'workspace-terminal-send');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, Methods.NATIVE_SESSION_SEND);
  assert.match(String(calls[0]!.params.text), /pane `dev:0\.0`[^]*tmux send-keys -t '%1'/);
});

test('at the link limit nothing new is started, and without admin access nothing is offered', () => {
  workers = Array.from({ length: SESSION_TMUX_LINK_CAP }, (_, index) => pane(`s${index}`, index));
  links = workers.map(link);
  const view = mount();
  assert.equal(litBindings(view.render(), '?disabled=')[0], true, 'Start is off');
  gateway.isGlobalAdmin = false;
  assert.match(litText(view.render()), /need a farm admin/);
  assert.doesNotMatch(litText(view.render()), /workspace-terminal-start/);
});

test('a session-wide link shows one pane and leaves the others attachable', () => {
  const first = pane('slot-1', 1);
  const second = pane('slot-1', 2);
  const whole = { ...link(first), pane: undefined };
  assert.equal(linkedPane(whole, [first, second]), first);
  assert.deepEqual(
    attachablePanes([first, second], [whole], { nodeId: 'host', cwd: '', filter: '' }),
    [second],
  );
});

test('an unreachable machine explains its own link and leaves the chat machine working', () => {
  const here = pane('dev', 1);
  const far = pane('far', 2);
  far.ref.nodeId = 'mini';
  workers = [here];
  links = [link(far), link(here)];
  const view = mount();
  assert.match(String(litBinding(view.render(), '.workerRefJson=')), /"dev"/);
  // The machine is read by name, which fails as a whole; the others come from the farm read.
  Reflect.get(view, 'updated').call(view);
  assert.match(asked.machine ?? '', /"machines":\["host"\]/);
  assert.match(asked.farm ?? '', /tmux\.worker\.list/);
  assert.doesNotMatch(asked.farm ?? '', /"machines"/);
  view.activeKey = sessionTmuxLinkKey(links[0]!);
  assert.match(litText(view.render()), /mini is not reporting its tmux panes/);
  elsewhere = [far];
  assert.match(String(litBinding(view.render(), '.workerRefJson=')), /"far"/);
});

test('a gateway machine without a slot offers no terminal and says why', () => {
  localSlots = [];
  const view = mount();
  assert.match(litText(view.render()), /has no farm slot/);
  assert.equal(litBindings(view.render(), '?disabled=')[0], true);
});

test('Refresh reads the links and both inventories again', () => {
  mount().refresh();
  assert.deepEqual(retried, ['links', 'machine', 'farm']);
});

test('opening another chat drops the shown pane but keeps the one its address names', () => {
  const view = mount();
  view.disableUrlSync = false;
  view.hasUpdated = true;
  view.activeKey = 'tmux:host/first:.%1';
  const switched = new Map([['sessionId', 'chat-0']]);
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { hash: '#native?nativeTerminal=tmux%3Ahost%2Fsecond%3A.%252' },
  });
  try {
    Reflect.get(view, 'willUpdate').call(view, switched);
    assert.equal(view.activeKey, 'tmux:host/second:.%2');
    location.hash = '#native';
    Reflect.get(view, 'willUpdate').call(view, switched);
    assert.equal(view.activeKey, '');
  } finally {
    Reflect.deleteProperty(globalThis, 'location');
  }
});
