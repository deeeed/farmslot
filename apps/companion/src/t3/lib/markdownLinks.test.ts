import assert from 'node:assert/strict';
import test from 'node:test';

import { buildChatSessionMentionIndex, parseChatSessionMentionLink } from '@farmslot/protocol';

import { resolveClipLink } from '../../lib/clip-link';
import { nativeSessionHref } from '../../lib/sessions-screen';

import { ENRICHED_INLINE_FILE_LINK_REGEX } from './enrichedLinkPresentation';
import { markdownWithInlineFileLinks } from './markdownInlineFileLinks';
import { sessionMentionInlineCodeLink } from './markdownLinks';

const PERF = '68a4ca41-0b6e-4c1f-9d2a-5e7f8a9b0c1d';
const OWN = '3508416a-be48-40ee-b448-0c8c47aa39f1';
const index = buildChatSessionMentionIndex([
  { id: PERF, executionNodeId: 'macpro', name: 'mm-harness-perf-architecture' },
  { id: OWN, executionNodeId: 'macwork', name: 'lead-lane' },
  { id: '7c0ffee1-1111-4222-8333-444455556666', executionNodeId: 'macpro', name: 'dup-name' },
  { id: '7c0ffee2-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'dup-name' },
]);
const mention = sessionMentionInlineCodeLink(index, { id: OWN, executionNodeId: 'macwork' });
const URL = `farmslot://view/#native?sessionId=${PERF}&executionNodeId=macpro`;
const link = (markdown: string) =>
  markdownWithInlineFileLinks(markdown, ENRICHED_INLINE_FILE_LINK_REGEX, mention);

test('inline code naming one session becomes an in-app session link', () => {
  assert.equal(
    link('Ask `mm-harness-perf-architecture` or `68a4ca41`.'),
    `Ask [\`mm-harness-perf-architecture\`](<${URL}>) or [\`68a4ca41\`](<${URL}>).`,
  );
  assert.equal(link(`\`${PERF}\``), `[\`${PERF}\`](<${URL}>)`);
});

test('unknown, ambiguous, generic, own-session and fenced mentions stay code', () => {
  const plain = 'Not `deadbeef`, `dup-name`, `lead-lane`, `3508416a`, `main` or `lead`.';
  assert.equal(link(plain), plain);
  const fenced = '```\nmm-harness-perf-architecture\n```\n\n    68a4ca41\n';
  assert.equal(link(fenced), fenced);
  const nested = '- > ~~~\n  > `68a4ca41`\n  > ~~~\n\nAfter `68a4ca41`.';
  assert.equal(link(nested), nested.replace('After `68a4ca41`', `After [\`68a4ca41\`](<${URL}>)`));
  const linked = '[`68a4ca41`](https://example.com)';
  assert.equal(link(linked), linked);
});

test('file chips keep priority over a session mention', () => {
  assert.equal(link('`src/demo.ts:3`'), '[src/demo.ts:3](<src/demo.ts:3>)');
});

test('a mention after `!` or inside a reference link with a next-line destination stays code', () => {
  assert.equal(link('Wow!`68a4ca41`'), 'Wow!`68a4ca41`');
  const reference = '[`68a4ca41`]\n\n[`68a4ca41`]:\n  https://example.com/doc';
  assert.equal(link(reference), reference);
});

test('a tapped mention opens that session chat screen; other view links do not route', () => {
  const session = parseChatSessionMentionLink(URL);
  assert.ok(session);
  const resolved = resolveClipLink(URL);
  assert.deepEqual(
    resolved?.kind === 'in-app' && resolved.target.kind === 'route' && resolved.target.route,
    nativeSessionHref(session),
    'the same chat screen a session link opens',
  );
  for (const other of [
    'farmslot://view/#settings',
    'farmslot://view/#fleet',
    'farmslot://pair?code=abc',
    `farmslot://view/#native?sessionId=${PERF}&executionNodeId=macpro&prefillCwd=/tmp`,
  ])
    assert.equal(parseChatSessionMentionLink(other), undefined, other);
});
