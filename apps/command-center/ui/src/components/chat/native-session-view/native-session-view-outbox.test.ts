import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import {
  Methods,
  type NativeCommandReceipt,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSendParams,
} from '@farmslot/protocol';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
Object.assign(globalThis, { location: new URL('http://localhost/') });
mock.module('../../../gateway-client.js', {
  namedExports: { gateway: { connectionState: 'connected' } },
});

const { sendNativeMessage } = await import('./native-session-view-composer-effects.js');
const outbox = await import('./native-session-view-outbox.js');
const { handleInteractiveCardSubmit, reconcileQueuedCardReceipts, recordCardReceipt } =
  await import('./native-session-view-card-attachment-effects.js');
const { nativeSends, reconcileQueuedCommands } =
  await import('./native-session-view-sent-commands.js');
const { NativeSessionViewState } = await import('./native-session-view-state.js');
type View = InstanceType<typeof NativeSessionViewState>;

const session: NativeSessionInfo = {
  id: 'session',
  generation: 'gen-1',
  hostPid: 1,
  runner: 'claude',
  nativeSessionId: 'native',
  ownerPrincipalId: 'owner',
  executionNodeId: 'local',
  accountContextId: 'account',
  cwd: '/repo',
  executable: 'claude',
  version: '1',
  mode: 'default',
  accountMode: 'native',
  state: 'running',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
    steer: true,
  },
};

interface Send {
  params: NativeSessionSendParams;
  answer(): void;
  fail(message: string): void;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A connected conversation whose sends are answered on demand. */
function open(scope: string) {
  const sends: Send[] = [];
  const host: View = Object.create(NativeSessionViewState.prototype);
  const fields = {
    selectedId: session.id,
    selectedNodeId: 'local',
    session,
    historyCurrent: true,
    connected: true,
    busy: false,
    invalidDelivery: false,
    error: '',
    revision: 1,
    draft: '',
    draftAttachments: [],
    pendingCommands: [],
    queuedCommands: [],
    receipts: [],
    transcript: { events: [], cursor: 0 },
    sentAttachmentPreviews: new Map(),
    sessionKey: (suffix: string) => `${scope}:${suffix}`,
    schedule: () => undefined,
    cardReceipts: new Map(),
    storageScope: scope,
    worker: null,
    reconcileQueuedCardReceipts: (extra?: readonly NativeCommandReceipt[]) =>
      reconcileQueuedCardReceipts(host, extra),
    recordCardReceipt: (...args: Parameters<View['recordCardReceipt']>) =>
      recordCardReceipt(host, ...args),
    deliver: (command: Parameters<View['deliver']>[0]) => outbox.deliverLocalCommand(host, command),
    api: {
      request: (method: string, params: NativeSessionSendParams) => {
        assert.equal(method, Methods.NATIVE_SESSION_SEND);
        return new Promise((resolve, reject) => {
          sends.push({
            params,
            answer: () => resolve({ commandId: params.commandId, submitted: true }),
            fail: (message) => reject(new Error(message)),
          });
        });
      },
    },
  };
  for (const [key, value] of Object.entries(fields))
    Object.defineProperty(host, key, { value, writable: true, configurable: true });
  const submit = (text: string, delivery?: 'steer') => {
    host.draft = text;
    return sendNativeMessage(host, delivery);
  };
  const saved = (): { text: string }[] => JSON.parse(stored.get(`${scope}:outbox:session`) ?? '[]');
  return { host, sends, submit, saved };
}

const receipt = (
  commandId: string,
  change: Partial<NativeCommandReceipt> = {},
): NativeCommandReceipt => ({
  commandId,
  generation: 'gen-1',
  state: 'pending',
  submitted: false,
  accepted: false,
  ...change,
});

const page = (commands: NativeCommandReceipt[], generation = 'gen-1'): NativeSessionReadResult => ({
  session: { ...session, generation },
  events: [],
  cursor: 0,
  hasMore: false,
  commands,
  pendingRequests: [],
});

const states = (host: View) => outbox.sessionOutbox(host).map((item) => [item.text, item.state]);

test('rapid sends queue while the first is in flight and reach the host in order', async () => {
  const { host, sends, submit, saved } = open('fifo');
  const all = ['one', 'two', 'three'].map((text) => submit(text));
  // Each submit cleared the draft at once: a repeated Enter has nothing left to send.
  assert.equal(host.draft, '');
  await sendNativeMessage(host);
  assert.equal(host.canSend, true, 'an unanswered send does not lock the composer');
  assert.deepEqual(states(host), [
    ['one', 'sending'],
    ['two', 'sending'],
    ['three', 'sending'],
  ]);
  assert.deepEqual(
    saved().map((item) => item.text),
    ['one', 'two', 'three'],
  );
  for (const [index, text] of ['one', 'two', 'three'].entries()) {
    await settle();
    assert.equal(sends.length, index + 1, 'one request at a time');
    assert.equal(sends[index]!.params.text, text);
    sends[index]!.answer();
  }
  await Promise.all(all);
});

test('a message sent while the previous one is submitted but not accepted goes out', async () => {
  const { host, sends, submit } = open('unaccepted');
  const first = submit('one');
  sends[0]!.answer();
  await first;
  const { commandId } = sends[0]!.params;
  host.receipts = [receipt(commandId, { state: 'unknown', submitted: true })];
  outbox.settlePendingCommands(host, page(host.receipts), false);
  assert.equal(host.pendingCommands.length, 1, 'still held until the runner accepts it');
  assert.equal(host.canSend, true);
  void submit('two', 'steer');
  assert.equal(sends[1]!.params.text, 'two');
  assert.equal(sends[1]!.params.delivery, 'steer');
  sends[1]!.answer();
});

test('an unconfirmed send offers its own Retry and Dismiss and blocks nothing', async () => {
  const { host, sends, submit, saved } = open('unconfirmed');
  const first = submit('one', 'steer');
  const second = submit('two');
  sends[0]!.fail('socket closed');
  await first;
  assert.deepEqual(states(host), [
    ['one', 'unconfirmed'],
    ['two', 'sending'],
  ]);
  assert.equal(outbox.sessionOutbox(host)[0]!.error, 'socket closed');
  assert.equal(host.error, '', 'only the message itself reports it');
  assert.equal(host.canSend, true);
  sends[1]!.answer();
  await second;

  const retried = outbox.retryPendingCommand(host, sends[0]!.params.commandId);
  assert.deepEqual(sends[2]!.params, sends[0]!.params, 'the same command, so never run twice');
  // Retry again while it is on its way: nothing more goes out.
  await outbox.retryPendingCommand(host, sends[0]!.params.commandId);
  assert.equal(sends.length, 3);
  sends[2]!.fail('socket closed again');
  await retried;
  outbox.dismissPendingCommand(host, sends[1]!.params.commandId);
  outbox.dismissPendingCommand(host, sends[0]!.params.commandId);
  assert.deepEqual(states(host), [['two', 'sending']], 'an answered send is not dismissed');
  assert.deepEqual(
    saved().map((item) => item.text),
    ['two'],
  );
});

test('each message settles on its own receipt', async () => {
  const { host, sends, submit, saved } = open('settle');
  const all = ['one', 'two', 'three'].map((text) => submit(text));
  for (let index = 0; index < 3; index += 1) {
    await settle();
    sends[index]!.answer();
  }
  await Promise.all(all);
  const [one, two, three] = sends.map((send) => send.params.commandId);
  host.receipts = [
    receipt(one!, { state: 'failed' }),
    receipt(two!, { queued: true }),
    receipt(three!, { state: 'failed' }),
  ];
  host.draft = 'typing';
  reconcileQueuedCommands(host, host.receipts, []);
  outbox.settlePendingCommands(host, page(host.receipts), false);
  assert.deepEqual(host.pendingCommands, []);
  assert.deepEqual(
    host.queuedCommands.map((command) => command.text),
    ['two'],
  );
  assert.equal(host.draft, 'one\n\nthree\n\ntyping', 'dropped unsent, in order');
  assert.deepEqual(saved(), []);
});

test('a message still waiting for its turn when the session restarts returns to the draft', async () => {
  const { host, sends, submit } = open('restart');
  const first = submit('one');
  const second = submit('two');
  outbox.settlePendingCommands(host, page([], 'gen-2'), false);
  assert.equal(host.draft, 'two', 'the first may have arrived, the second never left');
  sends[0]!.answer();
  await Promise.all([first, second]);
  assert.equal(sends.length, 1);
});

test('a reload keeps the outbox, takes over an older saved command and sends nothing', async () => {
  const before = open('reload');
  void before.submit('one');
  const { host, sends, saved } = open('reload');
  const legacy = {
    sessionId: 'session',
    executionNodeId: 'local',
    generation: 'gen-1',
    commandId: 'legacy',
    text: 'from the old version',
  };
  stored.set('reload:command:session', JSON.stringify(legacy));
  outbox.loadPendingCommands(host);
  assert.equal(stored.has('reload:command:session'), false);
  assert.deepEqual(
    saved().map((item) => item.text),
    ['from the old version', 'one'],
  );
  assert.equal(states(host)[0]![1], 'unconfirmed', 'nobody waits for its answer any more');
  assert.equal(host.canSend, true);
  assert.equal(sends.length, 0);
  before.sends[0]!.answer();
});

test('an unconfirmed card reply keeps its card closed until its Retry or Dismiss settles it', async () => {
  const { host, sends } = open('card');
  const card = 'local:session:card-1';
  const reply = async () => {
    const submitted = handleInteractiveCardSubmit(host, card, {
      card: {
        kind: 'choice',
        title: 'Pick',
        questions: [{ id: 'q', prompt: 'Q', options: [{ label: 'Option A' }] }],
      },
      replyText: 'Option A',
      summary: 'A',
    });
    sends.at(-1)!.fail('timed out');
    await submitted;
    return sends.at(-1)!.params.commandId;
  };
  const first = await reply();
  assert.deepEqual(host.cardReceipts.get(card), {
    phase: 'queued',
    commandId: first,
    summary: 'A',
  });
  outbox.dismissPendingCommand(host, first);
  assert.equal(host.cardReceipts.has(card), false, 'the card can be answered again');

  const second = await reply();
  const retried = outbox.retryPendingCommand(host, second);
  sends.at(-1)!.answer();
  await retried;
  host.receipts = [receipt(second, { state: 'completed', submitted: true, accepted: true })];
  outbox.settlePendingCommands(host, page(host.receipts), true);
  assert.deepEqual(host.cardReceipts.get(card), { phase: 'submitted', summary: 'A' });
});

test('a first prompt is kept under its own session when the reader has moved to another node', () => {
  const { host } = open('moved');
  host.selectedId = 'other';
  host.selectedNodeId = 'mini';
  const command = {
    sessionId: 'session',
    executionNodeId: 'macpro',
    generation: 'gen-1',
    commandId: 'first',
    text: 'first prompt',
  };
  assert.equal(outbox.storePendingCommand(host, command), true);
  assert.deepEqual(host.pendingCommands, [], 'not shown in the other conversation');
  assert.ok(stored.has('farmslot-native:moved:node:macpro:outbox:session'));
});

test('a message the host queued keeps its saved copy when the browser refuses the move', async () => {
  const { host, sends, submit, saved } = open('quota');
  const sent = submit('one');
  sends[0]!.answer();
  await sent;
  const { commandId } = sends[0]!.params;
  host.receipts = [receipt(commandId, { queued: true })];
  const { setItem } = localStorage;
  localStorage.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  try {
    reconcileQueuedCommands(host, host.receipts, []);
  } finally {
    localStorage.setItem = setItem;
  }
  assert.equal(host.queuedCommands.length, 1);
  assert.deepEqual(
    saved().map((item) => item.text),
    ['one'],
  );
  assert.equal(nativeSends.state(commandId), undefined, 'its send state is released');
  host.receipts = [receipt(commandId, { state: 'completed', submitted: true, accepted: true })];
  reconcileQueuedCommands(host, host.receipts, []);
  assert.deepEqual(saved(), [], 'and leaves once settled');
});
