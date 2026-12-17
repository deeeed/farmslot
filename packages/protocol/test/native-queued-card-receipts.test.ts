import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeTimelineEntry } from '../src/client-cache/index.js';
import { formatChoiceCardReply, validateInteractiveCard } from '../src/interactive-cards.js';
import {
  applyQueuedCardReplies,
  countConversationArtifactDecisions,
  extractConversationArtifacts,
  nativeSteerWaitingOnTool,
  queuedCardReplyReceipts,
  splitConversationArtifacts,
} from '../src/native-session-models/index.js';
import type { NativeCommandReceipt, NativeSessionEvent } from '../src/rpc/native-session.js';

function event(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 's1',
    generation: 'g1',
    sequence,
    at: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    ...extra,
  };
}

function cardEntry(key: number, cards: readonly Record<string, unknown>[]): NativeTimelineEntry {
  const text = cards
    .map((card) => ['```farmslot-card', JSON.stringify(card), '```'].join('\n'))
    .join('\n\n');
  return { key, kind: 'assistant', text, event: event(key, 'text.delta', { text }) };
}

function queued(commandId: string, text?: string): NativeCommandReceipt {
  return {
    generation: 'g1',
    commandId,
    state: 'pending',
    submitted: false,
    accepted: false,
    queued: true,
    ...(text === undefined ? {} : { text }),
  };
}

const rollout = {
  kind: 'choice',
  id: 'rollout',
  title: 'Pick rollout',
  questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }, { label: 'Fleet' }] }],
};

function rolloutReply(): string {
  const card = validateInteractiveCard(rollout);
  assert.ok(card?.kind === 'choice');
  return formatChoiceCardReply(card, { track: ['Canary'] });
}

test('a queued card reply behind another queued message marks its card queued', () => {
  const items = extractConversationArtifacts([cardEntry(1, [rollout])], { sessionScope: 's' });
  const receipts = queuedCardReplyReceipts(items, [
    queued('other-client', 'unrelated follow-up'),
    queued('card-reply', rolloutReply()),
  ]);
  assert.deepEqual(receipts, {
    's:1:0': { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
  });
  const settled = { ...queued('card-reply', rolloutReply()), queued: false, submitted: true };
  assert.deepEqual(queuedCardReplyReceipts(items, [settled]), {});
});

test('a queued reply reaches the reissued same-id card, never a distinct same-title card', () => {
  const entries = [cardEntry(1, [rollout]), cardEntry(2, [rollout])];
  const items = extractConversationArtifacts(entries, { sessionScope: 's' });
  assert.deepEqual(queuedCardReplyReceipts(items, [queued('card-reply', rolloutReply())]), {
    's:2:0': { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
  });
  const twin = extractConversationArtifacts(
    [cardEntry(1, [rollout, { ...rollout, id: 'rollout-b' }])],
    { sessionScope: 's' },
  );
  assert.deepEqual(queuedCardReplyReceipts(twin, [queued('card-reply', rolloutReply())]), {});
});

test('one queued reply bound to a card by its receipt never marks a distinct same-title card', () => {
  const twin = { ...rollout, id: 'rollout-b' };
  const answered = new Map([
    ['s:1:0', { phase: 'queued' as const, commandId: 'card-reply', summary: 'Canary' }],
  ]);
  const items = extractConversationArtifacts([cardEntry(1, [rollout, twin])], {
    sessionScope: 's',
    cardReceipts: answered,
  });
  assert.deepEqual(queuedCardReplyReceipts(items, [queued('card-reply', rolloutReply())]), {});
  const reissued = extractConversationArtifacts(
    [cardEntry(1, [rollout, twin]), cardEntry(2, [rollout])],
    { sessionScope: 's', cardReceipts: answered },
  );
  // A second browser answers the reissue too: the distinct same-title card s:1:1 stays open.
  for (const commands of [
    [queued('card-reply', rolloutReply())],
    [queued('card-reply', rolloutReply()), queued('second-reply', rolloutReply())],
  ])
    assert.deepEqual(queuedCardReplyReceipts(reissued, commands), {
      's:2:0': { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
    });
});

test('a queued reply leaves its card pending for every surface: counts and the Open/Past split', () => {
  const extracted = extractConversationArtifacts(
    [cardEntry(1, [rollout]), cardEntry(2, [rollout])],
    {
      sessionScope: 's',
    },
  );
  assert.equal(applyQueuedCardReplies(extracted, []), extracted);
  const items = applyQueuedCardReplies(extracted, [queued('card-reply', rolloutReply())]);
  assert.deepEqual(
    items.map((item) => [item.cardKey, item.decisionState, item.receiptLabel]),
    [
      ['s:1:0', 'superseded', 'Superseded'],
      ['s:2:0', 'pending', 'Queued'],
    ],
  );
  assert.equal(countConversationArtifactDecisions(items).openDecisionCount, 0);
  assert.deepEqual(splitConversationArtifacts(items).open, []);
});

test('a mid-turn steer waits on the running tool call until the runner accepts it', () => {
  const session = { state: 'running' as const, generation: 'g1' };
  const steered: NativeCommandReceipt = {
    generation: 'g1',
    commandId: 'steer-1',
    state: 'unknown',
    submitted: true,
    accepted: false,
    steered: true,
  };
  const submitted = event(9, 'command.submitted', {
    commandId: 'steer-1',
    text: 'go',
    data: { directSteer: true },
  });
  assert.equal(nativeSteerWaitingOnTool(session, [steered], [submitted], 'Bash'), 'Bash');
  assert.equal(nativeSteerWaitingOnTool(session, [steered], [submitted], undefined), undefined);
  assert.equal(
    nativeSteerWaitingOnTool({ ...session, state: 'idle' }, [steered], [submitted], 'Bash'),
    undefined,
  );
  const taken = { ...steered, accepted: true, state: 'accepted' as const };
  assert.equal(nativeSteerWaitingOnTool(session, [taken], [submitted], 'Bash'), undefined);
  const acceptedEvent = event(10, 'command.accepted', { commandId: 'steer-1' });
  assert.equal(
    nativeSteerWaitingOnTool(session, [steered], [submitted, acceptedEvent], 'Bash'),
    undefined,
  );
  const interruptQueued = { ...steered, submitted: false, queued: true, state: 'pending' as const };
  assert.equal(nativeSteerWaitingOnTool(session, [interruptQueued], [], 'Bash'), undefined);
});
