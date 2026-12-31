import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import {
  Events,
  mergeSessionCardReceipts,
  Methods,
  type NativeSessionCardReceiptsUpdateParams,
  type NativeSessionInfo,
  type SessionCardReceipts,
} from '@farmslot/protocol';
import { interactiveCardKeys, type NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import { getEffectiveConversationArtifacts } from '../../lib/native-artifacts';
import { createInteractiveCardReceiptStore } from '../../lib/native-conversation-storage';

import type { NativeCardSendOutcome } from './native-conversation-controller.types';
import type { UseNativeConversationCardsInput } from './use-native-conversation-cards';

const stored = new Map<string, string>();
mock.module('./native-conversation-controller.types', {
  namedExports: {
    cardReceiptStore: createInteractiveCardReceiptStore({
      getItem: async (key: string) => stored.get(key) ?? null,
      setItem: async (key: string, value: string) => void stored.set(key, value),
    }),
  },
});
mock.module('../../lib/resource-cache', { namedExports: { getResourceCache: () => undefined } });

const sessionId = '33333333-3333-4333-8333-333333333333';
const scope = `mini:${sessionId}`;
const session = { id: sessionId, executionNodeId: 'mini' } as NativeSessionInfo;

function gatewayClient(remote: SessionCardReceipts) {
  const updates: SessionCardReceipts[] = [];
  const listeners = new Set<(payload: unknown) => void>();
  const gateway = {
    remote,
    updates,
    listeners,
    online: true,
    request: async (method: string, params: unknown) => {
      if (!gateway.online) throw new Error('Gateway disconnected');
      if (method === Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE) {
        const { receipts, onlyMissing } = params as NativeSessionCardReceiptsUpdateParams;
        updates.push(receipts);
        gateway.remote = mergeSessionCardReceipts(gateway.remote, receipts, onlyMissing);
      }
      return { sessionId, executionNodeId: 'mini', cardReceipts: gateway.remote };
    },
    subscribe: (event: string, listener: (payload: unknown) => void) => {
      assert.equal(event, Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED);
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  return gateway;
}

/** A message holding one card, each in a turn of its own. */
function entryOf(sequence: number): NativeTimelineEntry {
  const card = { version: 1, kind: 'confirm', title: 'Ship it?' };
  const text = `\`\`\`farmslot-card\n${JSON.stringify(card)}\n\`\`\``;
  const at = '2026-12-01T00:00:00Z';
  const commandId = `turn-${sequence}`;
  return {
    key: sequence,
    kind: 'assistant',
    text,
    event: { sessionId, generation: 'g', sequence, at, type: 'text.delta', commandId, text },
  };
}
const k = (sequence: number) => interactiveCardKeys(entryOf(sequence))[0]!;

/** The conversation screen's cards hook in real React, on a page that holds one card and no reply. */
async function openConversation(remote: SessionCardReceipts, worker = false) {
  const { useNativeConversationCards } = await import('./use-native-conversation-cards');
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const gateway = gatewayClient(remote);
  let outcome: NativeCardSendOutcome | Promise<NativeCardSendOutcome> = { status: 'submitted' };
  const input: UseNativeConversationCardsInput = {
    client: gateway,
    worker,
    reopenCardsRef: { current: () => undefined },
    streaming: {
      session,
      snapshot: undefined,
      transcript: { events: [] },
      historyObservation: { subscriptionId: 'first' },
      historyTargetRef: { current: undefined },
      latestCommandsRef: { current: [] },
      latestEventsRef: { current: [] },
    },
    sendTextRef: { current: async () => outcome },
    alive: { current: true },
  };
  let hook!: ReturnType<typeof useNativeConversationCards>;
  function Harness(props: { input: UseNativeConversationCardsInput }) {
    hook = useNativeConversationCards(props.input);
    return null;
  }
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  const show = (subscriptionId = 'first', client = gateway) =>
    act(async () => {
      const streaming = { ...input.streaming, historyObservation: { subscriptionId } };
      root.render(React.createElement(Harness, { input: { ...input, client, streaming } }));
      await settle();
    });
  await show();
  const entries = [entryOf(10)];
  return {
    gateway,
    show,
    receipt: () => hook.cardReceipts[`${scope}:${k(10)}`],
    /** The host reports these commands undelivered, and these as sent. */
    report: (undelivered: string[], sent: string[] = []) =>
      act(async () => {
        input.streaming.latestEventsRef.current = sent.map((commandId) => ({
          sessionId,
          generation: 'g',
          sequence: 20,
          at: '2026-12-01T00:00:00Z',
          type: 'command.submitted',
          commandId,
        }));
        input.reopenCardsRef.current(
          undelivered.map((commandId) => ({ commandId, generation: 'g', sessionId, text: '' })),
        );
        await settle();
      }),
    state: () =>
      getEffectiveConversationArtifacts(entries, {
        sessionScope: scope,
        cardReceipts: hook.cardReceipts,
        commands: [],
      })[0]?.decisionState,
    act: (work: (cards: typeof hook) => unknown) =>
      act(async () => {
        await work(hook);
        await settle();
      }),
    announce: () =>
      act(async () => {
        for (const listener of gateway.listeners) listener({ sessionId, executionNodeId: 'mini' });
        await settle();
      }),
    answer: (next: NativeCardSendOutcome | Promise<NativeCardSendOutcome>) => void (outcome = next),
    close: async () => {
      await act(async () => root.unmount());
      dom.restore();
      stored.clear();
    },
  };
}

test('a card dismissed in Command Center closes here on its change event, without a reload', async () => {
  const open = await openConversation({});
  try {
    assert.equal(open.state(), 'open');
    open.gateway.remote = { [k(10)]: { phase: 'dismissed' } };
    await open.announce();
    assert.equal(open.state(), 'dismissed');
  } finally {
    await open.close();
  }
  assert.equal(open.gateway.listeners.size, 0);
});

test('a card dispatched elsewhere is closed when the page opens, with no reply turn loaded', async () => {
  const open = await openConversation({
    [k(10)]: { phase: 'dispatched', runId: 'run-1', summary: 'dev' },
  });
  try {
    assert.equal(open.state(), 'handled');
  } finally {
    await open.close();
  }
});

test('Dismiss and Send reach the gateway; a queued reply stays here until another device settles it', async () => {
  const open = await openConversation({});
  try {
    await open.act((cards) => cards.dismissCard(`${scope}:${k(11)}`));
    await open.act((cards) => cards.submitCard(`${scope}:${k(12)}`, 'reply', 'Yes'));
    open.answer({ status: 'queued', commandId: 'c1' });
    await open.act((cards) => cards.submitCard(`${scope}:${k(10)}`, 'reply', 'Yes'));
    assert.deepEqual(open.gateway.updates, [
      { [k(11)]: { phase: 'dismissed' } },
      { [k(12)]: { phase: 'submitted', summary: 'Yes' } },
    ]);
    assert.equal(open.state(), 'pending');
    open.gateway.remote = {
      ...open.gateway.remote,
      [k(10)]: { phase: 'submitted', summary: 'Yes' },
    };
    await open.announce();
    assert.equal(open.state(), 'handled');
  } finally {
    await open.close();
  }
});

test('a card answered again waits for its own reply, not the older receipt', async () => {
  const older = { phase: 'submitted', summary: 'older' } as const;
  const open = await openConversation({ [k(10)]: older });
  const send = async (commandId: string) => {
    open.answer({ status: 'queued', commandId });
    let outcome: NativeCardSendOutcome | undefined;
    await open.act(async (cards) => {
      outcome = await cards.submitCard(`${scope}:${k(10)}`, 'reply', 'newer');
    });
    assert.equal(outcome?.status, 'queued');
    assert.equal(open.receipt()?.phase, 'queued', 'locked while it waits');
    // In an object: returned bare, the promise would be awaited here.
    return { delivered: outcome?.status === 'queued' ? outcome.delivered : undefined };
  };
  try {
    const dropped = await send('c1');
    await open.announce();
    assert.equal(open.receipt()?.phase, 'queued', 'reading the older receipt again');
    await open.report(['c1']);
    assert.equal(await dropped.delivered, false);
    assert.deepEqual(open.receipt(), older);

    const sent = await send('c2');
    await open.report([], ['c2']);
    assert.equal(await sent.delivered, true);
    assert.deepEqual(open.receipt(), { phase: 'submitted', summary: 'newer' });
  } finally {
    await open.close();
  }
});

test('a Dismiss made offline is sent when the conversation is admitted again', async () => {
  const open = await openConversation({});
  const warned = mock.method(console, 'warn', () => undefined);
  try {
    open.gateway.online = false;
    await open.act((cards) => cards.dismissCard(`${scope}:${k(10)}`));
    assert.equal(open.state(), 'dismissed');
    assert.equal(warned.mock.callCount(), 1);
    open.gateway.online = true;
    await open.show('second');
    assert.deepEqual(open.gateway.remote, { [k(10)]: { phase: 'dismissed' } });
  } finally {
    warned.mock.restore();
    await open.close();
  }
});

test("another gateway's receipts start over, and a late reply reports to its own gateway", async () => {
  const open = await openConversation({ [k(10)]: { phase: 'dismissed' } });
  try {
    assert.equal(open.state(), 'dismissed');
    let answered!: (outcome: NativeCardSendOutcome) => void;
    open.answer(new Promise((resolve) => (answered = resolve)));
    await open.act((cards) => void cards.submitCard(`${scope}:${k(12)}`, 'reply', 'Yes'));
    const other = gatewayClient({});
    await open.show('second', other);
    assert.equal(open.state(), 'open');
    await open.act(() => answered({ status: 'submitted' }));
    assert.deepEqual(open.gateway.updates, [{ [k(12)]: { phase: 'submitted', summary: 'Yes' } }]);
    assert.deepEqual(other.updates, []);
  } finally {
    await open.close();
  }
});

test("a run worker's cards stay on this device", async () => {
  const open = await openConversation({ [k(10)]: { phase: 'dismissed' } }, true);
  try {
    await open.act((cards) => cards.dismissCard(`${scope}:${k(11)}`));
    assert.deepEqual(open.gateway.updates, []);
    assert.equal(open.state(), 'open');
  } finally {
    await open.close();
  }
});
