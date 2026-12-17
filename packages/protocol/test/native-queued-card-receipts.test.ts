import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeTimelineEntry } from '../src/client-cache/index.js';
import { formatChoiceCardReply, validateInteractiveCard } from '../src/interactive-cards.js';
import {
  extractConversationArtifacts,
  nativeSteerWaitingOnTool,
  queuedCardReplyReceipts,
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

test('a queued receipt recorded on a card carries to its same-id reissue while still queued', () => {
  const recorded = new Map([
    ['s:1:0', { phase: 'queued' as const, commandId: 'card-reply', summary: 'Canary' }],
  ]);
  const items = extractConversationArtifacts([cardEntry(1, [rollout]), cardEntry(2, [rollout])], {
    sessionScope: 's',
    cardReceipts: recorded,
  });
  assert.deepEqual(queuedCardReplyReceipts(items, [queued('card-reply')]), {
    's:2:0': { phase: 'queued', commandId: 'card-reply', summary: 'Canary' },
  });
  assert.deepEqual(queuedCardReplyReceipts(items, []), {});
});

test('a steered message waits on the running tool call until the transcript shows it', () => {
  const session = { state: 'running' as const, generation: 'g1' };
  const steered: NativeCommandReceipt = {
    generation: 'g1',
    commandId: 'steer-1',
    state: 'unknown',
    submitted: false,
    accepted: false,
    steered: true,
  };
  assert.equal(nativeSteerWaitingOnTool(session, [steered], [], 'Bash'), 'Bash');
  assert.equal(nativeSteerWaitingOnTool(session, [steered], [], undefined), undefined);
  assert.equal(
    nativeSteerWaitingOnTool({ ...session, state: 'idle' }, [steered], [], 'Bash'),
    undefined,
  );
  assert.equal(
    nativeSteerWaitingOnTool(session, [{ ...steered, state: 'accepted' }], [], 'Bash'),
    undefined,
  );
  const shown = event(9, 'command.submitted', { commandId: 'steer-1', text: 'go' });
  assert.equal(nativeSteerWaitingOnTool(session, [steered], [shown], 'Bash'), undefined);
});
