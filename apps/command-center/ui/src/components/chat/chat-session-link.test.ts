import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type ChatOpenSessionDetail,
  type ChatSessionPeekHost,
  closeSessionPeek,
  handleOpenSession,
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
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { href: PAGE } });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'location', saved);
    else Reflect.deleteProperty(globalThis, 'location');
  });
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
  return { session: { id: 's1' }, compact: false, workspaceExpanded: false, ...overrides };
}

test('parseChatSessionLink reads deep, in-page, alias and absolute session links only', () => {
  for (const href of [
    'farmslot://view/#native?sessionId=s2&executionNodeId=macwork',
    '#native?sessionId=s2&executionNodeId=macwork',
    'https://farm.test/#native?sessionId=s2&executionNodeId=macwork',
  ])
    assert.deepEqual(parseChatSessionLink(href, PAGE), PEEK, href);
  assert.deepEqual(parseChatSessionLink('#chat?sessionId=s2', PAGE), {
    sessionId: 's2',
    executionNodeId: 'local',
    hash: '#chat?sessionId=s2',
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
  withPage(t);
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

  const untaken = click();
  assert.equal(openChatSessionLink(untaken, source, PEEK.hash), false);
  assert.equal(untaken.defaultPrevented, false, 'the browser follows the hash link');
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

test('a link to the open conversation is a no-op', () => {
  const host = peekHost();
  const self = openEvent({ ...PEEK, sessionId: 's1' });
  handleOpenSession(host, self, false);
  assert.equal(self.defaultPrevented, true, 'no navigation to the screen already shown');
  assert.equal(host.peekSession, undefined);
});

test('switching conversations or toggling Workspace puts the peek away; close restores', () => {
  for (const key of ['selectedId', 'selectedNodeId', 'workspace']) {
    const host = peekHost({ peekSession: PEEK });
    leaveSessionPeekOnChange(host, new Map([[key, undefined]]));
    assert.equal(host.peekSession, undefined, key);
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
