import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildChatSessionMentionIndex,
  chatSessionMentionIndex,
  type ChatSessionMentionSource,
  parseChatSessionMentionLink,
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
  { id: 'c0c0a002-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'app.xcworkspace' },
  {
    id: 'c0c0a003-1111-4222-8333-444455556666',
    executionNodeId: 'mini',
    name: 'ui.code-workspace',
  },
  { id: 'c0c0a004-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'perf-v1.2' },
  { id: 'c0c0a005-1111-4222-8333-444455556666', executionNodeId: 'mini', name: 'bundle-a.7z' },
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
  for (const file of ['perf-notes.md', 'app.xcworkspace', 'ui.code-workspace', 'bundle-a.7z'])
    assert.equal(resolve(file), undefined, file);
  assert.equal(resolve('perf-v1.2'), 'c0c0a004-1111-4222-8333-444455556666', 'a version dot');
  for (const code of [
    ' 68a4ca41',
    '68a4ca41\t',
    ' mm-harness-perf-architecture',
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

test('the index key is exact content, and the memo follows array identity', () => {
  assert.equal(buildChatSessionMentionIndex([...sessions].reverse()).key, index.key);
  const keys = new Set([index.key]);
  // Each one-character change of one session is new content, so a new key.
  for (const swap of ['bfb26fa4', '6288383c', '6288383d', '00000000']) {
    const changed = [{ ...sessions[0]!, id: `${swap}-0b6e-4c1f-9d2a-5e7f8a9b0c1d` }];
    const key = buildChatSessionMentionIndex(changed).key;
    assert.ok(!keys.has(key), swap);
    keys.add(key);
    assert.equal(buildChatSessionMentionIndex([...changed]).key, key, 'equal content, same key');
  }
  assert.equal(buildChatSessionMentionIndex([]).key, '');
  assert.equal(chatSessionMentionIndex(sessions), chatSessionMentionIndex(sessions));
});

test('only an exact mention link parses back to its session', () => {
  const mention = resolveChatSessionMention('68a4ca41', index)!;
  assert.deepEqual(parseChatSessionMentionLink(mention.farmslotUrl), {
    id: PERF,
    executionNodeId: 'macpro',
  });
  for (const href of [
    'farmslot://view/#native?sessionId=s1',
    'farmslot://view/#native?sessionId=s1&executionNodeId=n1&prefillCwd=/tmp',
    'farmslot://view/#native?sessionId=s1&executionNodeId=n1&draft=hi',
    'farmslot://view/#native?sessionId=s%201&executionNodeId=n1',
    'farmslot://view/#settings?section=pairing',
    'farmslot://view/#fleet',
    'https://example.com/#native?sessionId=s1&executionNodeId=n1',
  ])
    assert.equal(parseChatSessionMentionLink(href), undefined, href);
});

// Two inventories a 32-bit FNV-1a fingerprint of the content could not tell apart.
const COLLIDING_PREFIXES = ['0005a0f5', '000cec20'] as const;
const collidingInventory = (prefix: string) => [
  sessions[0]!,
  { id: `${prefix}-1111-4222-8333-444455556666`, executionNodeId: 'mini', name: 'coverage-lane' },
];

test('inventories that collide under a content hash still get distinct keys', () => {
  const [a, b] = COLLIDING_PREFIXES.map((prefix) =>
    buildChatSessionMentionIndex(collidingInventory(prefix)),
  );
  assert.notEqual(a!.key, b!.key);
  assert.equal(resolveChatSessionMention('coverage-lane', b!)?.sessionId.slice(0, 8), '000cec20');
});
