import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CardReceiptSync,
  type CardReceiptSyncHost,
  interactiveCardKeys,
  nativeTimeline,
  type NativeTimelineEntry,
} from '../../src/client-cache/index.js';
import { applyConversationDeltaEvents } from '../../src/client-cache/native-conversation-events.js';
import type { NativeSessionEvent } from '../../src/index.js';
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
/** Any well-formed card key. */
const k = (card: number) => `${card.toString(16).padStart(14, '0')}:0`;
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
  assert.equal(parseSessionCardReceipts({ [k(1)]: dismissed }).ok, true);
  assert.equal(parseSessionCardReceipts({ [`local:${k(1)}`]: dismissed }).ok, false);
  assert.equal(parseSessionCardReceipts({ '12:0': dismissed }).ok, false);
  assert.equal(parseSessionCardReceipts([dismissed]).ok, false);
});

test('a scoped key splits on the node, the session and the card', () => {
  assert.deepEqual(splitScopedCardKey(`mini:7777:${sessionId}:${k(12)}`), {
    executionNodeId: 'mini:7777',
    sessionId,
    cardKey: k(12),
  });
  assert.equal(splitScopedCardKey(`local:not-a-session:${k(12)}`), undefined);
  assert.equal(splitScopedCardKey(k(12)), undefined);
});

test('a started run is final, and only a confirmed one settles an uncertain dispatch', () => {
  const after = (current: SessionCardReceipts[string], next: SessionCardReceipts[string]) =>
    mergeSessionCardReceipts({ [k(1)]: current }, { [k(1)]: next })[k(1)];
  assert.deepEqual(after(dismissed, submitted), submitted);
  assert.deepEqual(after(submitted, dismissed), dismissed);
  assert.deepEqual(after(uncertain, dismissed), uncertain);
  assert.deepEqual(after(uncertain, dispatched), dispatched);
  for (const next of [dismissed, submitted, uncertain, { ...dispatched, runId: 'run-2' }])
    assert.deepEqual(after(dispatched, next), dispatched);
});

test('the cap drops the first recorded, keeps dispatch locks, and ignores an evicted resend', () => {
  const start = Object.fromEntries(
    Array.from({ length: SESSION_CARD_RECEIPT_CAP - 1 }, (_, index) => [k(index), dismissed]),
  );
  const cards = { [k(900)]: dispatched, ...start };
  // Answering a card again makes it the latest.
  const again = mergeSessionCardReceipts(cards, { [k(0)]: submitted });
  const full = mergeSessionCardReceipts(again, { [k(901)]: submitted });
  assert.equal(Object.keys(full).length, SESSION_CARD_RECEIPT_CAP);
  assert.deepEqual(full[k(900)], dispatched);
  assert.deepEqual(full[k(901)], submitted);
  assert.deepEqual(full[k(0)], submitted);
  assert.equal(full[k(1)], undefined);
  assert.equal(mergeSessionCardReceipts(full, { [k(1)]: dismissed }, true), full);
  assert.equal(mergeSessionCardReceipts(full, { [k(901)]: submitted }), full);
});

/** A gateway's stored receipts, and devices reading and writing them. */
function shared() {
  let stored: SessionCardReceipts = {};
  const calls: string[] = [];
  let failure: Error | undefined;
  const device = (
    local: Record<string, InteractiveCardReceipt> = {},
    beforeLocal: () => void = () => undefined,
  ) => {
    const failures: unknown[] = [];
    const host: CardReceiptSyncHost = {
      request: async (method, params) => {
        calls.push(method);
        if (failure) throw failure;
        if ('receipts' in params)
          stored = mergeSessionCardReceipts(stored, params.receipts, params.onlyMissing);
        return { ...target, cardReceipts: stored };
      },
      localReceipts: async () => {
        beforeLocal();
        return Object.entries(local);
      },
      changed: () => undefined,
      failed: (error) => failures.push(error),
    };
    return { sync: new CardReceiptSync(host), local, failures };
  };
  return {
    device,
    calls,
    stored: () => stored,
    settle: (receipts: SessionCardReceipts) => {
      stored = mergeSessionCardReceipts(stored, receipts);
    },
    fail: (error: Error | undefined) => void (failure = error),
  };
}

const at = '2026-12-01T00:00:00Z';
const delta = (sequence: number, text: string): NativeSessionEvent => ({
  sessionId,
  generation: 'g',
  sequence,
  at,
  type: 'text.delta',
  text,
});

function cardText(key: number): string {
  const body = {
    version: 1,
    kind: 'choice',
    id: `rollout-${key}`,
    title: 'Pick rollout',
    questions: [{ id: 'track', prompt: 'Track', options: [{ label: 'Canary' }] }],
  };
  return `\`\`\`farmslot-card\n${JSON.stringify(body)}\n\`\`\``;
}

function card(key: number): NativeTimelineEntry {
  const text = cardText(key);
  return { key, kind: 'assistant', text, event: delta(key, text) };
}

/** The live conversation after these events arrive one by one, as both clients fold them. */
function live(events: readonly NativeSessionEvent[]): NativeSessionEvent[] {
  let state: Parameters<typeof applyConversationDeltaEvents>[0] = {
    cursor: events[0]!.sequence - 1,
    events: [],
    retainedBytes: 0,
    historyBefore: 0,
  };
  for (const event of events)
    state = applyConversationDeltaEvents(state, {
      kind: 'delta',
      cursor: { sessionId, generation: 'g', sequence: event.sequence },
      page: { events: [event] },
    });
  return [...state.events];
}

test('the live conversation and a history page that starts at the card agree on its receipt', () => {
  const [first, second] = [cardText(1), cardText(2)];
  const events = [
    delta(100, 'Some prose first.\n\n'),
    delta(101, first.slice(0, 30)),
    delta(102, `${first.slice(30)}\n${second.slice(0, 20)}`),
    delta(103, `${second.slice(20)}\n`),
  ].map((event) => ({ ...event, commandId: 'turn' }));
  const joined = live(events);
  assert.deepEqual(
    joined.map((event) => event.sequence),
    [100],
    'the live conversation holds one joined event',
  );
  const read = (loaded: NativeSessionEvent[], receipts: SessionCardReceipts = {}) =>
    extractConversationArtifacts(nativeTimeline(loaded), {
      cardReceipts: receipts,
    }).map((item) => [item.cardKey, item.decisionState]);
  const [[firstKey], [secondKey]] = read(joined) as [[string, string], [string, string]];
  // Dispatched and dismissed from the live view, then read back from pages of any size.
  const receipts = mergeSessionCardReceipts({}, { [firstKey]: dispatched, [secondKey]: dismissed });
  const settled = [
    [firstKey, 'handled'],
    [secondKey, 'dismissed'],
  ];
  assert.deepEqual(read(joined, receipts), settled);
  assert.deepEqual(read(events, receipts), settled);
  assert.deepEqual(read(events.slice(1), receipts), settled);
  // A receipt this device stored by sequence before cards had their own key.
  assert.deepEqual(
    extractConversationArtifacts(nativeTimeline(joined), {
      cardReceipts: { '100:1': dismissed },
    }).map((item) => item.decisionState),
    ['open', 'dismissed'],
  );
});

test('identical cards are told apart within a turn, and by turn', () => {
  const text = cardText(1);
  const tool = { id: 't', name: 'x', kind: 'other', status: 'completed' } as const;
  const say = (sequence: number, commandId: string) => ({ ...delta(sequence, text), commandId });
  const events: NativeSessionEvent[] = [
    say(1, 'a'),
    { sessionId, generation: 'g', sequence: 2, at, type: 'tool.started', commandId: 'a', tool },
    say(3, 'a'),
    say(4, 'b'),
  ];
  const timeline = nativeTimeline(events);
  const keys = (entries: NativeTimelineEntry[]) =>
    entries.flatMap((entry) => interactiveCardKeys(entry));
  const [one, two, other] = keys(timeline);
  const hash = one!.slice(0, 14);
  assert.deepEqual([one, two], [`${hash}:0`, `${hash}:1`]);
  assert.notEqual(other!.slice(0, 14), hash);
  // An older page changes the place of a card already shown, so its entry must not be reused.
  const tail = nativeTimeline(events.slice(1));
  assert.equal(keys(tail)[0], one);
  assert.deepEqual(keys(nativeTimeline(events, tail)), [one, two, other]);
  assert.equal(nativeTimeline(events, timeline).at(-1), timeline.at(-1), 'unchanged is reused');
});

test('a receipt settled on one device closes the card on another, with no reply turn loaded', async () => {
  const gateway = shared();
  const phone = gateway.device();
  const desk = gateway.device();
  // The same card issued twice under new ids: reply text could never tell the two apart.
  const entries = [card(4), card(9)];
  const shown = entries.map((entry) => interactiveCardKeys(entry)[0]!);
  const states = () =>
    extractConversationArtifacts(entries, {
      sessionScope: `local:${sessionId}`,
      cardReceipts: desk.sync.synced,
    }).map((item) => item.decisionState);
  await desk.sync.sync(target);
  assert.deepEqual(states(), ['open', 'open']);

  await phone.sync.push(scoped(shown[0]!), dismissed);
  desk.sync.receive(target);
  await new Promise(setImmediate);
  assert.deepEqual(states(), ['dismissed', 'open']);

  await phone.sync.push(scoped(shown[1]!), submitted);
  await desk.sync.sync(target);
  assert.deepEqual(states(), ['dismissed', 'handled']);
});

test('queued and dispatching receipts never leave the device', async () => {
  const gateway = shared();
  const { sync } = gateway.device();
  await sync.push(scoped(k(4)), { phase: 'queued', commandId: 'c', summary: 's' });
  await sync.push(scoped(k(4)), { phase: 'dispatching', summary: 's' });
  await sync.push(k(4), dismissed);
  assert.deepEqual(gateway.calls, []);
});

test('a receipt that missed the gateway is sent once with the next read', async () => {
  const gateway = shared();
  const phone = gateway.device();
  gateway.fail(new Error('offline'));
  phone.local[scoped(k(4))] = dismissed;
  await phone.sync.push(scoped(k(4)), dismissed);
  assert.equal(phone.failures.length, 1);
  assert.equal(phone.sync.synced.size, 0, 'an unsaved receipt is not shown as synced');

  gateway.fail(undefined);
  await phone.sync.sync(target);
  assert.deepEqual(gateway.stored(), { [k(4)]: dismissed });
  gateway.calls.length = 0;
  await phone.sync.sync(target);
  assert.deepEqual(gateway.calls, [Methods.NATIVE_SESSION_CARD_RECEIPTS_GET]);
});

test('a resend that fails is tried again', async () => {
  const gateway = shared();
  let drop = true;
  const flaky = gateway.device({ [scoped(k(4))]: dismissed }, () => {
    if (drop) gateway.fail(new Error('dropped after the read'));
  });
  await flaky.sync.sync(target);
  drop = false;
  gateway.fail(undefined);
  await flaky.sync.sync(target);
  assert.deepEqual(gateway.stored(), { [k(4)]: dismissed });
});

test('a resend never undoes what another device settled after the read', async () => {
  const gateway = shared();
  const late = gateway.device({ [scoped(k(4))]: dismissed }, () =>
    gateway.settle({ [k(4)]: submitted }),
  );
  await late.sync.sync(target);
  assert.deepEqual(gateway.stored(), { [k(4)]: submitted });
  assert.deepEqual(late.sync.synced.get(scoped(k(4))), submitted);
});

test('a dispatch that missed the gateway still locks a card dismissed elsewhere', async () => {
  const gateway = shared();
  gateway.settle({ [k(4)]: dismissed, [k(5)]: dispatched });
  const desk = gateway.device({ [scoped(k(4))]: dispatched, [scoped(k(5))]: uncertain });
  await desk.sync.sync(target);
  assert.deepEqual(gateway.stored(), { [k(4)]: dispatched, [k(5)]: dispatched });
  assert.deepEqual(desk.sync.synced.get(scoped(k(4))), dispatched);
});

test('each subscription reads once, and only recent sessions are kept', async () => {
  const gateway = shared();
  gateway.settle({ [k(4)]: dismissed });
  const { sync } = gateway.device();
  const session = (index: number) => ({
    executionNodeId: 'local',
    sessionId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
  });
  const reads = async (index: number, subscription: string) => {
    gateway.calls.length = 0;
    sync.follow(session(index), subscription);
    await new Promise(setImmediate);
    return gateway.calls.length;
  };
  assert.equal(await reads(0, 'a'), 1);
  assert.equal(await reads(0, 'a'), 0);
  assert.equal(await reads(0, 'b'), 1);
  for (let index = 1; index <= 100; index += 1) await reads(index, 'a');
  assert.equal(sync.synced.size, 64);
  assert.equal(await reads(100, 'a'), 0);
  assert.equal(await reads(0, 'a'), 1, 'a dropped session is read again when shown');
});

test('a stale local receipt does not replace what the gateway holds', async () => {
  const gateway = shared();
  await gateway.device().sync.push(scoped(k(4)), submitted);
  const late = gateway.device({ [scoped(k(4))]: dismissed });
  await late.sync.sync(target);
  assert.deepEqual(gateway.stored(), { [k(4)]: submitted });
  assert.deepEqual(late.sync.synced.get(scoped(k(4))), submitted);
});

test('a gateway without synced receipts is no failure', async () => {
  const gateway = shared();
  gateway.fail(new Error('Unknown method: native.session.cardReceipts.get'));
  const phone = gateway.device({ [scoped(k(4))]: dismissed });
  await phone.sync.sync(target);
  assert.deepEqual(phone.failures, []);
});
