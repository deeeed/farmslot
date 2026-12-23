import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import type { PanelOwner } from '../../utils/panel-state-storage.js';

import type { WorkbenchTab } from './workbench-model.js';

const stored = new Map<string, string>();
let operator: string | undefined = 'me';
mock.module('../../utils/panel-state-scope.js', {
  namedExports: { panelStateScope: () => operator },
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
const { WorkbenchPanes, namedWorkbenchPosition } = await import('./workbench-panes.js');

const item = (ref: string): WorkbenchTab => ({ kind: 'file', ref });

/** A screen whose address and owner the test sets, as a route change would. */
class Screen {
  address = '';
  owner: PanelOwner | undefined;
  changes = 0;
  readonly workbench;
  constructor(slotId: string, address = '', route = 'slot') {
    this.owner = { kind: 'slot', slotId };
    this.address = address;
    this.workbench = new WorkbenchPanes(new FakeControllerHost(), {
      route,
      owner: () => this.owner,
      named: () => {
        const params = new URLSearchParams(this.address);
        return {
          tabs: params.getAll('file').map(item),
          position: namedWorkbenchPosition(params),
        };
      },
      nameable: () => true,
      known: ({ kind }) => kind === 'file',
      label: ({ ref }) => ref,
      render: () => undefined,
      home: () => item('home'),
      changed: () => this.changes++,
    });
    this.workbench.hostUpdate();
  }
  go(address: string) {
    this.address = address;
    this.workbench.applyAddress();
  }
  get seen() {
    return [this.workbench.position, ...this.workbench.shown.map(({ ref }) => ref)].join(' ');
  }
}

beforeEach(() => {
  stored.clear();
  operator = 'me';
});

test('nothing is open until the operator or an address opens it; each owner keeps its own', () => {
  const a = new Screen('a');
  assert.equal(a.seen, 'closed');
  assert.equal(stored.size, 0, 'arriving saves nothing');
  a.workbench.open(item('x'));
  assert.equal(new Screen('a').seen, 'side x');
  assert.equal(new Screen('b').seen, 'closed');
  a.workbench.setPosition('closed');
  assert.equal(new Screen('a').seen, 'closed');
  const back = new Screen('a');
  back.workbench.toggle();
  assert.equal(back.seen, 'side x', 'its tabs come back');
});

test('a link opens its item for the visit, and is saved once the operator changes something', () => {
  new Screen('a').workbench.open(item('mine'));
  const visit = new Screen('a', 'file=linked');
  assert.equal(visit.seen, 'side linked');
  assert.equal(new Screen('a').seen, 'side mine');
  visit.go('');
  assert.equal(visit.seen, 'side mine', 'Back returns to what was open');
  visit.go('file=linked');
  visit.workbench.open(item('other'));
  const saved = new Screen('a');
  assert.deepEqual(
    saved.workbench.tabs.map(({ ref }) => ref),
    ['mine', 'linked', 'other'],
  );
});

test('a position in a link holds for the visit; the chosen one is kept per route', () => {
  const visit = new Screen('a', 'file=x&workbench=top');
  assert.equal(visit.seen, 'top x');
  assert.equal(visit.workbench.addressPosition, 'top');
  assert.equal(new Screen('a', 'file=x').seen, 'side x');
  visit.workbench.setPosition('top');
  assert.equal(new Screen('b', 'file=y').seen, 'top y', 'every slot uses the chosen position');
  assert.equal(new Screen('a', 'file=x', 'native').seen, 'side x', 'other routes keep theirs');
  assert.equal(new Screen('a', 'workbench=closed').seen, 'closed');
  assert.equal(new Screen('c', 'workbench=split').seen, 'split home', 'an empty one opens home');
});

test('Alt+click opens the other pane, and leaving split closes no tab', () => {
  const { workbench } = new Screen('a');
  workbench.open(item('x'));
  workbench.open(item('y'), true);
  assert.equal(workbench.position, 'split');
  assert.deepEqual(
    workbench.shown.map(({ ref }) => ref),
    ['y', 'x'],
  );
  workbench.open(item('x'), true);
  assert.equal(workbench.tabs.length, 2, 'an open item gets the focus, no second tab');
  workbench.setPosition('side');
  assert.deepEqual(
    [workbench.position, workbench.tabs.map(({ ref }) => ref), workbench.current?.ref],
    ['side', ['x', 'y'], 'x'],
  );
});

test('Alt+click with nothing open still opens the other pane', () => {
  const { workbench } = new Screen('a');
  workbench.open(item('x'), true);
  assert.deepEqual(
    [workbench.position, ...workbench.shown.map(({ ref }) => ref)],
    ['split', 'x', 'home'],
  );
});

test("a position in one owner's link never merges the panes of the next", () => {
  const { workbench } = new Screen('b');
  workbench.open(item('x'));
  workbench.open(item('y'), true);
  const screen = new Screen('a', 'file=z&workbench=top');
  screen.owner = { kind: 'slot', slotId: 'b' };
  screen.address = '';
  screen.workbench.hostUpdate();
  assert.equal(screen.seen, 'split y x');
});

test('a visit the screen starts ends without a trace', () => {
  const screen = new Screen('a');
  screen.workbench.visit(item('drop'));
  assert.equal(screen.seen, 'side drop');
  screen.workbench.endVisit();
  assert.equal(screen.seen, 'closed');
  assert.equal(new Screen('a').seen, 'closed');
});

test('what the screen renames or drops changes the saved tabs too, also during a visit', () => {
  const kept = new Screen('a');
  kept.workbench.open(item('old'));
  kept.workbench.open(item('gone'));
  const visit = new Screen('a', 'file=linked');
  visit.workbench.replace(item('old'), item('new'));
  visit.workbench.drop(item('gone'));
  assert.equal(visit.seen, 'side linked');
  assert.deepEqual(
    new Screen('a').workbench.tabs.map(({ ref }) => ref),
    ['new'],
  );
});

test('a lost connection keeps the tabs, another operator gets their own', () => {
  const screen = new Screen('a');
  screen.workbench.open(item('x'));
  operator = undefined;
  screen.workbench.hostUpdate();
  assert.equal(screen.seen, 'side x');
  operator = 'someone-else';
  screen.workbench.hostUpdate();
  assert.equal(screen.seen, 'closed');
});

test('the address names the position only when a reload would show another one', () => {
  const screen = new Screen('a');
  const named = () => screen.workbench.addressPosition;
  assert.equal(named(), '');
  screen.workbench.open(item('x'));
  assert.equal(named(), '');
  screen.workbench.setPosition('split');
  assert.equal(named(), 'split');
  screen.workbench.setPosition('closed');
  assert.equal(named(), '');
  screen.workbench.open(item('x'));
  screen.go('workbench=closed');
  assert.equal(named(), 'closed');
});
