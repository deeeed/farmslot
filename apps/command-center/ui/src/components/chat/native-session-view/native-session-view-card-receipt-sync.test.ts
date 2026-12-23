import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  Events,
  type InteractiveCardReceipt,
  mergeSessionCardReceipts,
  Methods,
  type NativeSessionCardReceiptsUpdateParams,
  type SessionCardReceipts,
} from '@farmslot/protocol';
import { interactiveCardKeys, type NativeTimelineEntry } from '@farmslot/protocol/client-cache';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

const sessionId = '22222222-2222-4222-8222-222222222222';
const scope = `local:${sessionId}`;
let remote: SessionCardReceipts = {};
let online = true;
let workspace: string | undefined;
let runsCreated = 0;
/** Holds gateway reads, as a slow connection does. */
let held: Promise<void> | undefined;
const updates: SessionCardReceipts[] = [];
const listeners = new Map<string, (payload: unknown) => void>();
const announce = async () => {
  listeners.get(Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED)?.({
    sessionId,
    executionNodeId: 'local',
  });
  await settle();
};
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

mock.module('../native-workspace.js', { namedExports: {} });
mock.module('../../../gateway-client.js', {
  namedExports: {
    gateway: {
      subscribe: (event: string, listener: (payload: unknown) => void) => {
        listeners.set(event, listener);
        return () => listeners.delete(event);
      },
      request: async (method: string, params: NativeSessionCardReceiptsUpdateParams) => {
        if (!online) throw new Error('Gateway disconnected');
        if (method === Methods.RUN_CREATE) {
          runsCreated += 1;
          return { run: { id: 'run-9' } };
        }
        if (method === Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE) {
          updates.push(params.receipts);
          remote = mergeSessionCardReceipts(remote, params.receipts, params.onlyMissing);
        }
        await held;
        return { sessionId, executionNodeId: 'local', cardReceipts: remote };
      },
    },
  },
});
mock.module('../../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet: null }),
    subscribe: () => () => undefined,
  },
});
mock.module('../../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => undefined,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceNativeOwnerId: () => undefined,
    getResourceWorkspaceKey: () => workspace,
    subscribeResourceCache: () => () => undefined,
  },
});

const { NativeSessionView } = await import('../native-session-view.js');
const { getCachedArtifacts, effectiveCardReceipt } = await import('./native-session-view-model.js');
const { followSessionCardReceipts } = await import('../../../utils/native-card-receipt-sync.js');
const {
  activeDispatchReceipts,
  loadPersistedCardReceipts,
  savePersistedCardReceipt,
  subscribeCardReceiptListeners,
} = await import('../../../utils/native-session-card-receipts.js');

/** A message holding one card, each in a turn of its own. */
function entryOf(sequence: number): NativeTimelineEntry {
  const card = {
    version: 1,
    kind: 'choice',
    title: 'Ship it?',
    questions: [{ id: 'q', prompt: 'Ship', options: [{ label: 'Yes' }] }],
  };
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

/** An open view showing one page of history: a single card, with no reply turn loaded. */
function openView(key: number) {
  const view = new NativeSessionView();
  view.cardReceipts = loadPersistedCardReceipts();
  subscribeCardReceiptListeners(() => {
    view.cardReceipts = loadPersistedCardReceipts();
  });
  const entries = [entryOf(key)];
  return {
    view,
    cardKey: `${scope}:${k(key)}`,
    state: () => getCachedArtifacts(view, entries, scope)[0]?.decisionState,
  };
}
const follow = async (subscriptionId: string) => {
  followSessionCardReceipts({ id: sessionId, executionNodeId: 'local' }, subscriptionId);
  await settle();
};

test('a card dismissed on another device closes here on its change event, without a reload', async () => {
  const open = openView(10);
  await follow('first');
  assert.equal(open.state(), 'open');
  remote = { ...remote, [k(10)]: { phase: 'dismissed' } };
  await announce();
  assert.equal(open.state(), 'dismissed');
  assert.deepEqual(effectiveCardReceipt(open.view, open.cardKey), { phase: 'dismissed' });
});

test('a remote answer closes a paginated card and settles one this browser holds as queued', async () => {
  const open = openView(20);
  open.view.recordCardReceipt(open.cardKey, { phase: 'queued', commandId: 'c1', summary: 'Yes' });
  assert.equal(open.state(), 'pending');
  remote = { ...remote, [k(20)]: { phase: 'submitted', summary: 'Yes' } };
  await announce();
  assert.equal(open.state(), 'handled');
});

test('Dismiss, Send and Dispatch reach the gateway; a queued reply stays here', async () => {
  updates.length = 0;
  const { view } = openView(30);
  const settled: InteractiveCardReceipt = { phase: 'submitted', summary: 'Yes' };
  view.recordCardReceipt(`${scope}:${k(30)}`, { phase: 'dismissed' });
  view.recordCardReceipt(`${scope}:${k(31)}`, settled);
  view.recordCardReceipt(`${scope}:${k(32)}`, { phase: 'queued', commandId: 'c2', summary: 'Yes' });
  const params = { flowType: 'dev', project: 'demo', ticketOrPr: 'DEV-1' } as const;
  await view.handleInteractiveCardDispatch(`${scope}:${k(33)}`, params);
  await settle();
  assert.deepEqual(updates, [
    { [k(30)]: { phase: 'dismissed' } },
    { [k(31)]: settled },
    { [k(33)]: { phase: 'dispatched', runId: 'run-9', summary: 'demo · DEV-1 · dev' } },
  ]);
});

test('a card another device dispatched is not dispatched again here', async () => {
  const { view } = openView(40);
  remote = { ...remote, [k(40)]: { phase: 'dispatched', runId: 'run-phone', summary: 'dev' } };
  await announce();
  const params = { flowType: 'dev', project: 'demo', ticketOrPr: 'DEV-1' } as const;
  const result = await view.handleInteractiveCardDispatch(`${scope}:${k(40)}`, params);
  assert.deepEqual(result, { runId: 'run-phone' });
});

test('a dispatch asks the gateway first, for what this browser has not heard yet', async () => {
  const { view } = openView(41);
  const params = { flowType: 'dev', project: 'demo', ticketOrPr: 'DEV-1' } as const;
  const dispatch = (card: number) =>
    view.handleInteractiveCardDispatch(`${scope}:${k(card)}`, params);
  runsCreated = 0;
  // Settled elsewhere with no read and no change event since.
  remote = {
    ...remote,
    [k(41)]: { phase: 'dispatched', runId: 'run-phone', summary: 'dev' },
    [k(42)]: { phase: 'submitted', summary: 'dev' },
  };
  assert.deepEqual(await dispatch(41), { runId: 'run-phone' });
  await assert.rejects(dispatch(42), /already answered on another device/);
  assert.equal(view.cardReceipts.get(`${scope}:${k(42)}`)?.phase, 'submitted');

  const warned = mock.method(console, 'warn', () => undefined);
  online = false;
  await assert.rejects(dispatch(43), /Nothing was dispatched/);
  online = true;
  warned.mock.restore();
  assert.equal(view.cardReceipts.has(`${scope}:${k(43)}`), false, 'the card is open again');
  assert.equal(runsCreated, 0);
  assert.deepEqual(await dispatch(43), { runId: 'run-9' });
  assert.equal(runsCreated, 1);
});

test('a reload while a dispatch still asks the gateway leaves the card open', async () => {
  const { view } = openView(44);
  const cardKey = `${scope}:${k(44)}`;
  const params = { flowType: 'dev', project: 'demo', ticketOrPr: 'DEV-1' } as const;
  let answer!: () => void;
  held = new Promise((resolve) => (answer = resolve));
  runsCreated = 0;
  const dispatching = view.handleInteractiveCardDispatch(cardKey, params);
  assert.equal(view.cardReceipts.get(cardKey)?.phase, 'dispatching', 'locked in this tab');
  const second = await view.handleInteractiveCardDispatch(cardKey, params);
  assert.equal('status' in second && second.status, 'uncertain', 'a second click starts nothing');
  // A reload keeps storage and loses this tab's memory.
  const memory = new Map(activeDispatchReceipts);
  activeDispatchReceipts.clear();
  assert.equal(loadPersistedCardReceipts().has(cardKey), false, 'open again after a reload');
  for (const [key, receipt] of memory) activeDispatchReceipts.set(key, receipt);
  assert.equal(runsCreated, 0);
  held = undefined;
  answer();
  assert.deepEqual(await dispatching, { runId: 'run-9' });
  assert.equal(runsCreated, 1);
});

test('a dispatch another tab starts during the read is not started again', async () => {
  const { view } = openView(45);
  const cardKey = `${scope}:${k(45)}`;
  const params = { flowType: 'dev', project: 'demo', ticketOrPr: 'DEV-1' } as const;
  let answer!: () => void;
  held = new Promise((resolve) => (answer = resolve));
  runsCreated = 0;
  const dispatching = view.handleInteractiveCardDispatch(cardKey, params);
  savePersistedCardReceipt(cardKey, { phase: 'dispatched', runId: 'run-tab', summary: 'dev' });
  held = undefined;
  answer();
  assert.deepEqual(await dispatching, { runId: 'run-tab' });
  assert.equal(runsCreated, 0);
});

test('a Dismiss made offline is sent when the conversation is admitted again', async () => {
  const { view, state } = openView(50);
  const warned = mock.method(console, 'warn', () => undefined);
  online = false;
  view.recordCardReceipt(`${scope}:${k(50)}`, { phase: 'dismissed' });
  await settle();
  warned.mock.restore();
  assert.equal(warned.mock.callCount(), 1);
  assert.equal(state(), 'dismissed', 'this browser keeps its own receipt');
  assert.equal(remote[k(50)], undefined);
  online = true;
  await follow('second');
  assert.deepEqual(remote[k(50)], { phase: 'dismissed' });
});

test('a fixture view sends nothing to the gateway', async () => {
  updates.length = 0;
  const { view } = openView(60);
  const unused = async () => {
    throw new Error('not read here');
  };
  view.fixture = { catalog: unused, list: async () => ({ sessions: [] }), read: unused };
  view.recordCardReceipt(`${scope}:${k(60)}`, { phase: 'dismissed' });
  await settle();
  assert.deepEqual(updates, []);
});

test("one gateway's receipts do not show on another", async () => {
  workspace = 'first gateway';
  const open = openView(70);
  await follow('third');
  remote = { ...remote, [k(70)]: { phase: 'dismissed' } };
  await announce();
  assert.equal(open.state(), 'dismissed');
  workspace = 'second gateway';
  const warned = mock.method(console, 'warn', () => undefined);
  online = false;
  await follow('fourth');
  assert.equal(open.state(), 'open', 'nothing read from this gateway yet');
  online = true;
  warned.mock.restore();
});
