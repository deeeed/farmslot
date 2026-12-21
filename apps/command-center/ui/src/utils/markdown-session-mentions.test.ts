import assert from 'node:assert/strict';
import test from 'node:test';

import DOMPurify from 'dompurify';

import { buildChatSessionMentionIndex, chatSessionMentionIndex } from '@farmslot/protocol';

import {
  type ChatOpenSessionDetail,
  type ChatSessionPeekHost,
  handleOpenSession,
  openChatSessionLink,
} from '../components/chat/chat-session-link.js';

import { chatMarkdownHtml, renderChatMarkdown } from './markdown.js';

// DOMPurify has no DOM in node; the identity stands in, as in markdown.test.ts.
Reflect.set(DOMPurify, 'sanitize', (html: string) => html);

const PERF = '68a4ca41-0b6e-4c1f-9d2a-5e7f8a9b0c1d';
const OWN = '3508416a-be48-40ee-b448-0c8c47aa39f1';
const sessions = [
  { id: PERF, executionNodeId: 'macpro', name: 'mm-harness-perf-architecture' },
  { id: OWN, executionNodeId: 'macwork', name: 'lead-lane' },
  { id: '7c0ffee1-1111-4222-8333-444455556666', executionNodeId: 'macpro', name: 'dup-name' },
  { id: '7c0ffee2-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'dup-name' },
];
const options = {
  sessionMentions: chatSessionMentionIndex(sessions),
  currentSession: { id: OWN, executionNodeId: 'macwork' },
};
const PERF_LINK = `<a href="#native?sessionId=${PERF}&amp;executionNodeId=macpro">`;

test('inline code naming one session links to it; anything else stays code', () => {
  for (const fileLinks of [false, true]) {
    const md = [
      'Ask `mm-harness-perf-architecture` or `68a4ca41` or `' + PERF + '`.',
      'Not `deadbeef`, `dup-name`, `lead-lane` (this chat), `main` or `src/a.ts:3`.',
      '',
      '```',
      'mm-harness-perf-architecture',
      '```',
      '',
      '[see `68a4ca41`](https://example.com)',
    ].join('\n');
    const html = renderChatMarkdown(md, { ...options, fileLinks });
    assert.equal(html, chatMarkdownHtml(md, { ...options, fileLinks }));
    assert.equal(html.split(PERF_LINK).length - 1, 3, 'slug, prefix and full ID');
    assert.ok(html.includes(`${PERF_LINK}<code>mm-harness-perf-architecture</code></a>`));
    for (const plain of ['deadbeef', 'dup-name', 'lead-lane', 'main'])
      assert.match(html, new RegExp(`(?<!">)<code>${plain}</code>`), plain);
    assert.match(html, /<pre><code>mm-harness-perf-architecture<\/code><\/pre>/, 'fences stay');
    assert.doesNotMatch(html, /<a[^>]*>(?:(?!<\/a>).)*<a /s, 'never nests links');
    if (fileLinks) assert.match(html, /class="cm-file" data-file-path="src\/a.ts"/);
  }
  assert.doesNotMatch(renderChatMarkdown('`68a4ca41`'), /<a /, 'off without an index');
});

test('explicit view links keep priority over a session name', () => {
  const view = `farmslot://view/#runs?runId=mm-harness-perf-architecture`;
  const html = chatMarkdownHtml(`\`${view}\``, options);
  assert.match(html, /<a href="#runs\?runId=mm-harness-perf-architecture"><code>/);
});

test('session list updates re-render only blocks with inline code', (t) => {
  const sanitize = t.mock.method(DOMPurify, 'sanitize');
  const md = 'Plain block 4c1.\n\nCode `mm-harness-perf-architecture` 4c1.\n\nTail';
  renderChatMarkdown(md, options);
  sanitize.mock.resetCalls();
  renderChatMarkdown(md, { ...options, sessionMentions: chatSessionMentionIndex([...sessions]) });
  assert.equal(sanitize.mock.callCount(), 1, 'an equal list (new array) keeps the cache warm');
  sanitize.mock.resetCalls();
  const fewer = { ...options, sessionMentions: buildChatSessionMentionIndex(sessions.slice(1)) };
  const html = renderChatMarkdown(md, fewer);
  assert.equal(sanitize.mock.callCount(), 2, 'the inline-code block and the tail');
  assert.doesNotMatch(html, /<a /);
});

test('a changed session list never serves a cached block with the old link', () => {
  // A 32-bit FNV-1a content hash gives both inventories the same key.
  const inventory = (prefix: string) =>
    buildChatSessionMentionIndex([
      sessions[0]!,
      {
        id: `${prefix}-1111-4222-8333-444455556666`,
        executionNodeId: 'mini',
        name: 'coverage-lane',
      },
    ]);
  const md = 'See `coverage-lane` 9e2.\n\nTail';
  assert.match(renderChatMarkdown(md, { sessionMentions: inventory('00000000') }), /00000000/);
  for (const prefix of ['0005a0f5', '000cec20'])
    assert.match(
      renderChatMarkdown(md, { sessionMentions: inventory(prefix) }),
      new RegExp(prefix),
    );
});

function rendered(href: string) {
  return /href="([^"]+)"/
    .exec(renderChatMarkdown(`\`${href}\``, options))![1]
    .replace(/&amp;/g, '&');
}

test('a clicked mention peeks on desktop and navigates when narrow', (t) => {
  const page = { href: 'https://farm.test/#native', hash: '#native' };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: page });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'location', saved);
    else Reflect.deleteProperty(globalThis, 'location');
  });
  const href = rendered('68a4ca41');
  const click = () =>
    Object.assign(new Event('click', { cancelable: true }), {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    });
  for (const narrow of [false, true]) {
    const host: ChatSessionPeekHost = {
      session: { id: OWN, executionNodeId: 'macwork' },
      compact: false,
      workspaceExpanded: false,
    };
    const source = new EventTarget();
    source.addEventListener('chat-open-session', ((event: CustomEvent<ChatOpenSessionDetail>) =>
      handleOpenSession(host, event, narrow)) as EventListener);
    page.hash = '#native';
    assert.equal(openChatSessionLink(click(), source, href), true);
    const target = `#native?sessionId=${PERF}&executionNodeId=macpro`;
    assert.deepEqual(
      host.peekSession,
      narrow ? undefined : { sessionId: PERF, executionNodeId: 'macpro', hash: target },
    );
    assert.equal(page.hash, narrow ? target : '#native');
  }
  const modified = Object.assign(click(), { metaKey: true });
  assert.equal(openChatSessionLink(modified, new EventTarget(), href), false, 'Cmd-click new tab');
});
