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
let queries = 0;
class FixtureQuery {
  /** The element makes the linked-panes read first, the inventory second. */
  private readonly inventory = queries++ % 2 === 1;
  actable = true;
  get state() {
    return {
      status: 'ready',
      data: this.inventory ? { workers, nodes: [] } : { detail: { tmuxLinks: links } },
    };
  }
  setQuery() {}
  async retry() {}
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
    getState: () => ({ fleet: { slots: [{ machine: 'host', health: { ssh: 'LOCAL' } }] } }),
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
const { attachablePanes, linkedPane, tmuxPaneLink } = await import('./workspace-terminal-model.js');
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
  assert.deepEqual(copied, ['dev:0.0']);
  await press(view, 'workspace-terminal-send');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, Methods.NATIVE_SESSION_SEND);
  assert.match(String(calls[0]!.params.text), /tmux send-keys -t 'dev:0\.0'/);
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
