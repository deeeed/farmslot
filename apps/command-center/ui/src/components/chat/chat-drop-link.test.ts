import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  chatDropLink,
  type ChatDropPreviewHost,
  type ChatOpenDropDetail,
  handleOpenDrop,
  leaveWorkspaceItemOnSessionChange,
  openChatDropLink,
  restoreDropDrawer,
} from './chat-drop-link.js';

const GATEWAY = 'wss://farm.test/ws';
const PAGE = 'https://farm.test/#native?sessionId=s1';
const DROP = { key: 'farm-board', hash: '#drops?drop=farm-board' };

function withPage(t: { after(fn: () => void): void }) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const page = { href: PAGE, hash: '#native?sessionId=s1' };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: page });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'location', saved);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  return page;
}

function click(overrides: { button?: number; metaKey?: boolean; ctrlKey?: boolean } = {}) {
  return Object.assign(new Event('click', { cancelable: true }), {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  });
}

test('chatDropLink reads gateway, deep and in-page drop links and nothing else', () => {
  for (const href of [
    'https://farm.test/drops/farm-board',
    'farmslot://view/#drops?drop=farm-board',
    '#drops?drop=farm-board',
    // The shell rewrites in-page links to absolute ones before the message sees the click.
    'https://farm.test/#drops?drop=farm-board&projects=demo',
  ])
    assert.deepEqual(chatDropLink(href, GATEWAY, PAGE), DROP, href);
  for (const href of [
    'https://elsewhere.test/drops/farm-board',
    'https://elsewhere.test/#drops?drop=farm-board',
    '#drops',
    '#runs?drop=farm-board',
    'http://[bad',
  ])
    assert.equal(chatDropLink(href, GATEWAY, PAGE), undefined, href);
});

test('a drop link asks an ancestor to preview it and navigates only when none does', (t) => {
  const page = withPage(t);
  const source = new EventTarget();
  const asked: unknown[] = [];
  const preview = (event: Event) => {
    if (event instanceof CustomEvent) asked.push([event.detail, event.bubbles, event.composed]);
    event.preventDefault();
  };
  source.addEventListener('chat-open-drop', preview);
  const previewed = click();
  assert.equal(openChatDropLink(previewed, source, DROP.hash, GATEWAY), true);
  assert.equal(previewed.defaultPrevented, true);
  assert.deepEqual(asked, [[DROP, true, true]]);
  assert.equal(page.hash, '#native?sessionId=s1');

  source.removeEventListener('chat-open-drop', preview);
  assert.equal(
    openChatDropLink(click(), source, 'https://farm.test/drops/farm-board', GATEWAY),
    true,
  );
  assert.equal(page.hash, DROP.hash);

  // An in-page link keeps its own query, so the browser follows it unchanged.
  const inPage = click();
  assert.equal(openChatDropLink(inPage, source, `${DROP.hash}&q=summary`, GATEWAY), false);
  assert.equal(inPage.defaultPrevented, false);
});

test('modified and middle clicks stay with the browser', (t) => {
  const page = withPage(t);
  const source = new EventTarget();
  source.addEventListener('chat-open-drop', () => assert.fail('must not preview'));
  for (const overrides of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) {
    const event = click(overrides);
    assert.equal(openChatDropLink(event, source, DROP.hash, GATEWAY), false);
    assert.equal(event.defaultPrevented, false);
  }
  assert.equal(page.hash, '#native?sessionId=s1');
});

test('the chat view opens its workspace drawer on the drop, or declines', async () => {
  const opened: unknown[] = [];
  const makeHost = (overrides: Partial<ChatDropPreviewHost> = {}): ChatDropPreviewHost => ({
    session: {},
    compact: false,
    workspaceAllowed: true,
    hasFarmWorkspaceAccess: true,
    workspace: false,
    error: 'stale',
    updateComplete: Promise.resolve(true),
    renderRoot: {
      querySelector: () => ({ openDrop: async (...args) => void opened.push(args) }),
    },
    ...overrides,
  });
  const request = () =>
    new CustomEvent<ChatOpenDropDetail>('chat-open-drop', { detail: DROP, cancelable: true });

  const host = makeHost();
  const event = request();
  handleOpenDrop(host, event);
  handleOpenDrop(host, request());
  await host.updateComplete;
  assert.equal(event.defaultPrevented, true);
  assert.equal(host.workspace, true);
  assert.equal(host.error, '');
  // Only the first open brought the drawer in.
  assert.deepEqual(opened, [
    ['farm-board', true],
    ['farm-board', false],
  ]);

  for (const overrides of [
    { session: undefined },
    { compact: true },
    { workspaceAllowed: false },
    { hasFarmWorkspaceAccess: false },
  ]) {
    const declined = makeHost(overrides);
    const unhandled = request();
    handleOpenDrop(declined, unhandled);
    assert.equal(unhandled.defaultPrevented, false, JSON.stringify(overrides));
    assert.equal(declined.workspace, false);
  }
});

test('the page address reopens the drawer for its drop in a full chat only', () => {
  const view = { compact: false, selectedId: '', initialSessionId: 's1', workspace: false };
  const opens = (overrides: object, query = 'nativeDrop=farm-board') => {
    const host = { ...view, ...overrides };
    restoreDropDrawer(host, new URLSearchParams(query));
    return host.workspace;
  };
  assert.equal(opens({}), true);
  assert.equal(opens({ initialSessionId: '', selectedId: 's1' }), true);
  assert.equal(opens({ initialSessionId: '', worker: {} }), true);
  assert.equal(opens({}, 'sessionId=s1'), false);
  assert.equal(opens({ initialSessionId: '' }), false, 'no conversation to sit beside');
  assert.equal(opens({ compact: true }), false);
});

test('a file or drop stays with its session', () => {
  const after = (next: string, node = 'local') => {
    const params = new URLSearchParams(
      'sessionId=s1&nativeDrop=farm-board&nativeFile=a.ts&nativeFileLine=4',
    );
    leaveWorkspaceItemOnSessionChange(params, next, node);
    return params.toString();
  };
  assert.equal(after('s1'), 'sessionId=s1&nativeDrop=farm-board&nativeFile=a.ts&nativeFileLine=4');
  assert.deepEqual(
    [after('s2'), after(''), after('s1', 'other-node')],
    ['sessionId=s1', 'sessionId=s1', 'sessionId=s1'],
  );
});
