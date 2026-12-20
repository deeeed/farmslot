import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type ChatOpenSessionDetail,
  type ChatSessionPeekHost,
  closeSessionPeek,
  handleOpenSession,
  isOwnSessionEvent,
  leaveSessionPeekOnChange,
  openChatSessionLink,
  parseChatSessionLink,
} from './chat-session-link.js';

const PAGE = 'https://farm.test/#native?sessionId=s1';
const PEEK: ChatOpenSessionDetail = {
  sessionId: 's2',
  executionNodeId: 'macwork',
  hash: '#native?sessionId=s2&executionNodeId=macwork',
};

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

function click(overrides: { button?: number; metaKey?: boolean; shiftKey?: boolean } = {}) {
  return Object.assign(new Event('click', { cancelable: true }), {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  });
}

function openEvent(detail: ChatOpenSessionDetail = PEEK) {
  return new CustomEvent<ChatOpenSessionDetail>('chat-open-session', {
    detail,
    cancelable: true,
  });
}

function peekHost(overrides: Partial<ChatSessionPeekHost> = {}): ChatSessionPeekHost {
  return {
    session: { id: 's1', executionNodeId: 'local' },
    compact: false,
    workspaceExpanded: false,
    ...overrides,
  };
}

test('parseChatSessionLink reads deep, in-page, alias and absolute session links only', () => {
  for (const href of [
    'farmslot://view/#native?sessionId=s2&executionNodeId=macwork',
    '#native?sessionId=s2&executionNodeId=macwork',
    'https://farm.test/#native?sessionId=s2&executionNodeId=macwork',
  ])
    assert.deepEqual(parseChatSessionLink(href, PAGE), PEEK, href);
  // Open full selects a session only with its node named, so the hash always names one.
  assert.deepEqual(parseChatSessionLink('#chat?sessionId=s2', PAGE), {
    sessionId: 's2',
    executionNodeId: 'local',
    hash: '#native?sessionId=s2&executionNodeId=local',
  });
  for (const href of [
    '#native',
    '#native?executionNodeId=macwork',
    '#runs?runId=r1',
    '#drops?drop=farm-board',
    '#native?sessionId=s2&token=secret',
    'farmslot://view/#evil?sessionId=s2',
    'https://elsewhere.test/#native?sessionId=s2',
    'http://[bad',
  ])
    assert.equal(parseChatSessionLink(href, PAGE), undefined, href);
});

test('a session link asks an ancestor to show it and navigates when none does', (t) => {
  const page = withPage(t);
  const source = new EventTarget();
  const shown: ChatOpenSessionDetail[] = [];
  const take = (event: CustomEvent<ChatOpenSessionDetail>) => {
    shown.push(event.detail);
    event.preventDefault();
  };
  source.addEventListener('chat-open-session', take as EventListener);
  const taken = click();
  assert.equal(openChatSessionLink(taken, source, PEEK.hash), true);
  assert.equal(taken.defaultPrevented, true);
  assert.deepEqual(shown, [PEEK]);
  source.removeEventListener('chat-open-session', take as EventListener);

  assert.equal(page.hash, '#native?sessionId=s1', 'a shown session leaves the page where it is');

  const untaken = click();
  assert.equal(openChatSessionLink(untaken, source, '#native?sessionId=s2&sidebarWidth=320'), true);
  assert.equal(untaken.defaultPrevented, true);
  assert.equal(
    page.hash,
    '#native?sessionId=s2&sidebarWidth=320&executionNodeId=local',
    'the full screen gets the session with its node named',
  );
  assert.equal(openChatSessionLink(click(), source, '#runs?runId=r1'), false);
});

test('modified and middle clicks keep the browser new-tab behavior', (t) => {
  withPage(t);
  const source = new EventTarget();
  source.addEventListener('chat-open-session', () => assert.fail('must not open beside chat'));
  for (const event of [click({ metaKey: true }), click({ shiftKey: true }), click({ button: 1 })]) {
    assert.equal(openChatSessionLink(event, source, PEEK.hash), false);
    assert.equal(event.defaultPrevented, false);
  }
});

test('a desktop conversation shows the linked session; compact and narrow views pass it on', () => {
  const host = peekHost({ workspaceExpanded: true });
  const event = openEvent();
  handleOpenSession(host, event, false);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(host.peekSession, PEEK);
  assert.equal(host.workspaceExpanded, false);

  const next = { ...PEEK, sessionId: 's3', hash: '#native?sessionId=s3' };
  handleOpenSession(host, openEvent(next), false);
  assert.deepEqual(host.peekSession, next, 'another link swaps the peeked session');

  for (const [view, narrow] of [
    [peekHost({ compact: true }), false],
    [peekHost(), true],
    [peekHost({ session: undefined }), false],
  ] as const) {
    const passed = openEvent();
    handleOpenSession(view, passed, narrow);
    assert.equal(passed.defaultPrevented, false, 'bubbles on to an outer view or navigates');
    assert.equal(view.peekSession, undefined);
  }
});

test('a link to the open conversation is a no-op; the same id on another node is not', () => {
  const host = peekHost();
  const self = openEvent({ ...PEEK, sessionId: 's1', executionNodeId: 'local' });
  handleOpenSession(host, self, false);
  assert.equal(self.defaultPrevented, true, 'no navigation to the screen already shown');
  assert.equal(host.peekSession, undefined);
  const twin = { ...PEEK, sessionId: 's1' };
  handleOpenSession(host, openEvent(twin), false);
  assert.deepEqual(host.peekSession, twin);
});

test('file and drop events belong to the innermost session view they came through', () => {
  class SessionView extends EventTarget {
    readonly localName = 'native-session-view';
  }
  const outer = new SessionView();
  const peeked = new SessionView();
  const event = new Event('chat-open-file');
  peeked.addEventListener('chat-open-file', () => {
    assert.equal(isOwnSessionEvent(peeked, event), true);
    assert.equal(isOwnSessionEvent(outer, event), false, 'the conversation beside it ignores it');
  });
  peeked.dispatchEvent(event);
  const message = new EventTarget();
  const plain = new Event('chat-open-file');
  message.addEventListener('chat-open-file', () =>
    assert.equal(isOwnSessionEvent(outer, plain), true, 'no session view in between'),
  );
  message.dispatchEvent(plain);
});

test('switching conversations or toggling Workspace puts the peek away; close restores', () => {
  for (const key of ['selectedId', 'selectedNodeId', 'workspace']) {
    const host = peekHost({ peekSession: PEEK, workspaceExpanded: true });
    leaveSessionPeekOnChange(host, new Map([[key, undefined]]));
    assert.equal(host.peekSession, undefined, key);
    assert.equal(host.workspaceExpanded, false, `${key}: an expanded peek gives the width back`);
  }
  const kept = peekHost({ peekSession: PEEK });
  leaveSessionPeekOnChange(kept, new Map([['draft', '']]));
  assert.deepEqual(kept.peekSession, PEEK);

  const expanded = peekHost({ peekSession: PEEK, workspaceExpanded: true });
  closeSessionPeek(expanded);
  assert.equal(expanded.peekSession, undefined);
  assert.equal(expanded.workspaceExpanded, false);
  const workspaceOnly = peekHost({ workspaceExpanded: true });
  closeSessionPeek(workspaceOnly);
  assert.equal(workspaceOnly.workspaceExpanded, true, 'no peek: Workspace keeps its width');
});
