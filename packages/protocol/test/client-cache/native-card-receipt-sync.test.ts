import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CardReceiptSync,
  type CardReceiptSyncHost,
  type NativeTimelineEntry,
} from '../../src/client-cache/index.js';
import type { InteractiveCardReceipt } from '../../src/interactive-cards.js';
import { extractConversationArtifacts } from '../../src/native-session-models/index.js';
import {
  mergeSessionCardReceipts,
  parseSessionCardReceipts,
  parseSettledCardReceipt,
  SESSION_CARD_RECEIPT_CAP,
  type SessionCardReceipts,
  splitScopedCardKey,
} from '../../src/rpc/native-session-card-receipts.js';
import { Methods } from '../../src/rpc/registry.js';

const sessionId = '11111111-1111-4111-8111-111111111111';
const target = { sessionId, executionNodeId: 'local' };
const scoped = (card: string) => `local:${sessionId}:${card}`;
const dismissed = { phase: 'dismissed' } as const;
const submitted = { phase: 'submitted', summary: 'Canary' } as const;
const uncertain = { phase: 'dispatch-uncertain', summary: 'dev' } as const;
const dispatched = { phase: 'dispatched', runId: 'run-1', summary: 'dev' } as const;

test('only settled receipts parse, with their text bounded', () => {
  for (const receipt of [dismissed, submitted, uncertain, dispatched])
    assert.deepEqual(parseSettledCardReceipt(receipt), receipt);
  for (const value of [
    { phase: 'queued', commandId: 'c', summary: 's' },
    { phase: 'dispatching', summary: 's' },
    { phase: 'dispatched', summary: 'no run' },
    { phase: 'submitted' },
    'dismissed',
    null,
  ])
    assert.equal(parseSettledCardReceipt(value), undefined);
  const long = parseSettledCardReceipt({ phase: 'submitted', summary: 'x'.repeat(9_000) });
  assert.equal(long?.phase === 'submitted' && long.summary.length, 500);
  assert.equal(parseSessionCardReceipts({ '1:0': dismissed }).ok, true);
  assert.equal(parseSessionCardReceipts({ 'local:1:0': dismissed }).ok, false);
  assert.equal(parseSessionCardReceipts([dismissed]).ok, false);
});

test('a scoped key splits on the node, the session and the card', () => {
  assert.deepEqual(splitScopedCardKey(`mini:7777:${sessionId}:12:3`), {
    executionNodeId: 'mini:7777',
    sessionId,
    cardKey: '12:3',
  });
  assert.equal(splitScopedCardKey('local:not-a-session:12:3'), undefined);
  assert.equal(splitScopedCardKey('12:3'), undefined);
});

test('a started run is final, and only a confirmed one settles an uncertain dispatch', () => {
  const after = (current: SessionCardReceipts[string], next: SessionCardReceipts[string]) =>
    mergeSessionCardReceipts({ '1:0': current }, { '1:0': next })['1:0'];
  assert.deepEqual(after(dismissed, submitted), submitted);
  assert.deepEqual(after(submitted, dismissed), dismissed);
  assert.deepEqual(after(uncertain, dismissed), uncertain);
  assert.deepEqual(after(uncertain, dispatched), dispatched);
  for (const next of [dismissed, submitted, uncertain, { ...dispatched, runId: 'run-2' }])
    assert.deepEqual(after(dispatched, next), dispatched);
});

test('the cap drops the oldest cards, keeps dispatch locks, and ignores an evicted resend', () => {
  const cards = Object.fromEntries(
    Array.from({ length: SESSION_CARD_RECEIPT_CAP }, (_, index) => [`${index + 10}:0`, dismissed]),
  );
  const full = mergeSessionCardReceipts(cards, { '1:0': dispatched, '999:0': submitted });
  assert.equal(Object.keys(full).length, SESSION_CARD_RECEIPT_CAP);
  assert.deepEqual(full['1:0'], dispatched);
  assert.deepEqual(full['999:0'], submitted);
  assert.equal(full['10:0'], undefined);
  assert.equal(mergeSessionCardReceipts(full, { '10:0': dismissed }), full);
  assert.equal(mergeSessionCardReceipts(full, { '999:0': submitted }), full);
});

/** A gateway's stored receipts, and devices reading and writing them. */
function shared() {
  let stored: SessionCardReceipts = {};
  const calls: string[] = [];
  let failure: Error | undefined;
  const device = (local: Record<string, InteractiveCardReceipt> = {}) => {
    const failures: unknown[] = [];
    const host: CardReceiptSyncHost = {
      request: async (method, params) => {
        calls.push(method);
        if (failure) throw failure;
        if ('receipts' in params) stored = mergeSessionCardReceipts(stored, params.receipts);
        return { ...target, cardReceipts: stored };
      },
      localReceipts: () => Object.entries(local),
      changed: () => undefined,
      failed: (error) => failures.push(error),
    };
    return { sync: new CardReceiptSync(host), local, failures };
  };
  return {
    device,
    calls,
    stored: () => stored,
    fail: (error: Error | undefined) => void (failure = error),
  };
}

function card(key: number): NativeTimelineEntry {
  const body = {
    version: 1,
    kind: 'choice',
    id: `rollout-${key}`,
    title: 'Pick rollout',
    questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }] }],
  };
  const text = `\`\`\`farmslot-card\n${JSON.stringify(body)}\n\`\`\``;
  const at = '2026-12-01T00:00:00Z';
  return {
    key,
    kind: 'assistant',
    text,
    event: { sessionId, generation: 'g', sequence: key, at, type: 'text.delta', text },
  };
}

test('a receipt settled on one device closes the card on another, with no reply turn loaded', async () => {
  const gateway = shared();
  const phone = gateway.device();
  const desk = gateway.device();
  // The same card issued twice under new ids: reply text could never tell the two apart.
  const entries = [card(4), card(9)];
  const states = () =>
    extractConversationArtifacts(entries, {
      sessionScope: `local:${sessionId}`,
      cardReceipts: desk.sync.synced,
    }).map((item) => item.decisionState);
  await desk.sync.sync(target);
  assert.deepEqual(states(), ['open', 'open']);

  await phone.sync.push(scoped('4:0'), dismissed);
  desk.sync.receive(target);
  await new Promise(setImmediate);
  assert.deepEqual(states(), ['dismissed', 'open']);

  await phone.sync.push(scoped('9:0'), submitted);
  await desk.sync.sync(target);
  assert.deepEqual(states(), ['dismissed', 'handled']);
});

test('queued and dispatching receipts never leave the device', async () => {
  const gateway = shared();
  const { sync } = gateway.device();
  await sync.push(scoped('4:0'), { phase: 'queued', commandId: 'c', summary: 's' });
  await sync.push(scoped('4:0'), { phase: 'dispatching', summary: 's' });
  await sync.push('4:0', dismissed);
  assert.deepEqual(gateway.calls, []);
});

test('a receipt that missed the gateway is sent once with the next read', async () => {
  const gateway = shared();
  const phone = gateway.device();
  gateway.fail(new Error('offline'));
  phone.local[scoped('4:0')] = dismissed;
  await phone.sync.push(scoped('4:0'), dismissed);
  assert.equal(phone.failures.length, 1);
  assert.equal(phone.sync.synced.size, 0, 'an unsaved receipt is not shown as synced');

  gateway.fail(undefined);
  await phone.sync.sync(target);
  assert.deepEqual(gateway.stored(), { '4:0': dismissed });
  gateway.calls.length = 0;
  await phone.sync.sync(target);
  assert.deepEqual(gateway.calls, [Methods.NATIVE_SESSION_CARD_RECEIPTS_GET]);
});

test('a stale local receipt does not replace what the gateway holds', async () => {
  const gateway = shared();
  await gateway.device().sync.push(scoped('4:0'), submitted);
  const late = gateway.device({ [scoped('4:0')]: dismissed });
  await late.sync.sync(target);
  assert.deepEqual(gateway.stored(), { '4:0': submitted });
  assert.deepEqual(late.sync.synced.get(scoped('4:0')), submitted);
});

test('a gateway without synced receipts is no failure', async () => {
  const gateway = shared();
  gateway.fail(new Error('Unknown method: native.session.cardReceipts.get'));
  const phone = gateway.device({ [scoped('4:0')]: dismissed });
  await phone.sync.sync(target);
  assert.deepEqual(phone.failures, []);
});
