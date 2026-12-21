import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildChatSessionMentionIndex,
  chatSessionMentionIndex,
  type ChatSessionMentionSource,
  resolveChatSessionMention,
} from '../src/surfaces/chat-session-mentions.js';

const PERF = '68a4ca41-0b6e-4c1f-9d2a-5e7f8a9b0c1d';
const LEAD = '3508416a-be48-40ee-b448-0c8c47aa39f1';
const sessions: ChatSessionMentionSource[] = [
  { id: PERF, executionNodeId: 'macpro', name: 'mm-harness-perf-architecture' },
  { id: LEAD, executionNodeId: 'macwork', name: 'lead' },
  { id: '7c0ffee1-1111-4222-8333-444455556666', executionNodeId: 'macpro', name: 'dup-name' },
  { id: '7c0ffee2-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'dup-name' },
  { id: 'abcdef12-1111-4222-8333-444455556666', executionNodeId: 'macpro' },
  { id: 'abcdef12-9999-4222-8333-444455556666', executionNodeId: 'mini' },
  { id: 'feedface-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'perf-notes.md' },
  { id: 'c0c0a000-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'copilot' },
  { id: 'c0c0a001-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'a-b' },
  {
    id: '0badc0de-1111-4222-8333-444455556666',
    executionNodeId: 'mini',
    name: 'worker-lane',
    workerManaged: true,
  },
];
const index = buildChatSessionMentionIndex(sessions);
const resolve = (code: string) => resolveChatSessionMention(code, index)?.sessionId;

test('a distinctive slug names its one session with both link forms', () => {
  assert.deepEqual(resolveChatSessionMention('mm-harness-perf-architecture', index), {
    sessionId: PERF,
    executionNodeId: 'macpro',
    hash: `#native?sessionId=${PERF}&executionNodeId=macpro`,
    farmslotUrl: `farmslot://view/#native?sessionId=${PERF}&executionNodeId=macpro`,
  });
});

test('a full UUID or its 8-hex prefix names one session; unknown SHAs stay code', () => {
  assert.equal(resolve('68a4ca41'), PERF);
  assert.equal(resolve(PERF), PERF);
  assert.equal(resolve('3508416a'), LEAD);
  assert.equal(resolve('deadbeef'), undefined);
  assert.equal(resolve('68A4CA41'), undefined);
  assert.equal(resolve('68a4ca4'), undefined);
});

test('generic words, short names and non-slugs never link', () => {
  for (const word of ['lead', '0', 'test', 'chat', 'main', 'copilot', 'a-b'])
    assert.equal(resolve(word), undefined, word);
});

test('a name or ID prefix shared by two sessions is ambiguous', () => {
  assert.equal(resolve('dup-name'), undefined);
  assert.equal(resolve('abcdef12'), undefined);
});

test('paths, files, URLs and multi-token code never link', () => {
  assert.equal(resolve('perf-notes.md'), undefined);
  for (const code of [
    'src/mm-harness-perf-architecture',
    'mm-harness-perf-architecture.ts',
    'https://mm-harness-perf-architecture',
    'mm-harness-perf-architecture now',
  ])
    assert.equal(resolve(code), undefined, code);
});

test('worker-managed sessions are not linkable', () => {
  assert.equal(resolve('worker-lane'), undefined);
  assert.equal(resolve('0badc0de'), undefined);
});

test('a mention of the current session is not a link', () => {
  assert.equal(
    resolveChatSessionMention('68a4ca41', index, { id: PERF, executionNodeId: 'macpro' }),
    undefined,
  );
  assert.equal(
    resolveChatSessionMention('68a4ca41', index, { id: PERF, executionNodeId: 'mini' })?.sessionId,
    PERF,
  );
});

test('the index key follows content, and the memo follows array identity', () => {
  assert.equal(buildChatSessionMentionIndex([...sessions].reverse()).key, index.key);
  assert.notEqual(buildChatSessionMentionIndex(sessions.slice(1)).key, index.key);
  assert.equal(buildChatSessionMentionIndex([]).key, '');
  assert.equal(chatSessionMentionIndex(sessions), chatSessionMentionIndex(sessions));
});
