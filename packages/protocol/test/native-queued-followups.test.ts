import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeCommandReceipt, NativeSessionInfo } from '../src/index.js';
import {
  boundNativeQueuedReceiptText,
  canSteerAllQueuedFollowUps,
  coalesceNativeQueuedTexts,
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedHeader,
  formatNativeQueuedTruncatedNotice,
  isNativeReceiptActivelyQueued,
  NATIVE_QUEUED_FALLBACK_LABEL,
  NATIVE_QUEUED_TEXT_MAX_BYTES,
  nativeQueuedRowStatus,
  NativeSendQueue,
  resolveNativeOutbox,
  resolveNativeQueuedFollowUps,
  summarizeNativeQueuedFollowUp,
} from '../src/native-session-models/queued-followups.js';

function makeSession(
  overrides: Partial<
    Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'>
  > = {},
): Pick<NativeSessionInfo, 'state' | 'generation' | 'capabilities' | 'workerManaged'> {
  return {
    state: 'running',
    generation: 'gen-1',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
      cancelQueued: true,
    },
    ...overrides,
  };
}

test('isNativeReceiptActivelyQueued only matches unsubmitted active queued receipts', () => {
  assert.equal(
    isNativeReceiptActivelyQueued({ queued: true, submitted: false, state: 'pending' }),
    true,
  );
  assert.equal(
    isNativeReceiptActivelyQueued({ queued: true, submitted: true, state: 'pending' }),
    false,
  );
  assert.equal(
    isNativeReceiptActivelyQueued({ queued: true, submitted: false, state: 'failed' }),
    false,
  );
  assert.equal(
    isNativeReceiptActivelyQueued({ queued: true, submitted: false, state: 'completed' }),
    false,
  );
  assert.equal(
    isNativeReceiptActivelyQueued({ queued: false, submitted: false, state: 'pending' }),
    false,
  );
  assert.equal(isNativeReceiptActivelyQueued(undefined), false);
});

test('boundNativeQueuedReceiptText enforces 4 KiB UTF-8 limit without splitting code points', () => {
  const short = boundNativeQueuedReceiptText('Run smoke tests after this turn');
  assert.deepEqual(short, { text: 'Run smoke tests after this turn' });

  const emojiPayload = '🚀'.repeat(1500); // 6000 UTF-8 bytes
  const bounded = boundNativeQueuedReceiptText(emojiPayload);
  assert.equal(bounded.textTruncated, true);
  assert.ok(Buffer.byteLength(bounded.text, 'utf8') <= NATIVE_QUEUED_TEXT_MAX_BYTES);
  assert.equal(bounded.text, '🚀'.repeat(1024));
  assert.equal(formatNativeQueuedTruncatedNotice(), 'Queued prompt preview truncated at 4 KiB.');
});

test('summarizeNativeQueuedFollowUp and attachment count formatting handle text, attachments, and fallback', () => {
  assert.equal(
    summarizeNativeQueuedFollowUp({ text: '\n  Check logs\nThen run build' }),
    'Check logs',
  );
  assert.equal(
    summarizeNativeQueuedFollowUp({ text: 'a'.repeat(140), attachmentCount: 1 }).length,
    110,
  );
  assert.equal(
    summarizeNativeQueuedFollowUp({ text: '   ', attachmentCount: 1 }),
    '1 attachment queued',
  );
  assert.equal(summarizeNativeQueuedFollowUp({ attachmentCount: 3 }), '3 attachments queued');
  assert.equal(summarizeNativeQueuedFollowUp({}), NATIVE_QUEUED_FALLBACK_LABEL);

  assert.equal(formatNativeQueuedAttachmentCount(0), undefined);
  assert.equal(formatNativeQueuedAttachmentCount(1), '1 attachment');
  assert.equal(formatNativeQueuedAttachmentCount(2), '2 attachments');
});

const imageRef = (attachmentId: string) => ({
  attachmentId,
  filename: `${attachmentId}.png`,
  mimeType: 'image/png' as const,
  kind: 'image' as const,
  byteLength: 4,
});

test('resolveNativeQueuedFollowUps surfaces remote receipt text, truncation, and attachmentCount while preferring local text', () => {
  const session = makeSession();
  const receipts: NativeCommandReceipt[] = [
    {
      generation: 'gen-1',
      commandId: 'cmd-remote',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'Verify PR #42 checks\nand report any flakes',
      textTruncated: true,
      attachmentCount: 2,
      attachmentRefs: [imageRef('r1'), imageRef('r2')],
    },
    {
      generation: 'gen-1',
      commandId: 'cmd-local',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'Full local',
      textTruncated: true,
      attachmentCount: 1,
    },
    {
      generation: 'gen-1',
      commandId: 'cmd-legacy',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
    },
  ];

  const items = resolveNativeQueuedFollowUps({
    session,
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Full local prompt text',
      attachments: [imageRef('a1'), imageRef('a2')],
    },
    receipts,
    events: [],
  });

  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    commandId: 'cmd-remote',
    text: 'Verify PR #42 checks\nand report any flakes',
    textTruncated: true,
    attachmentCount: 2,
    attachments: [imageRef('r1'), imageRef('r2')],
    attachmentsReadable: true,
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: false,
    inlineEditable: false,
    steerable: true,
    isLocal: false,
  });
  assert.deepEqual(items[1], {
    commandId: 'cmd-local',
    text: 'Full local prompt text',
    textTruncated: false,
    attachmentCount: 2,
    attachments: [imageRef('a1'), imageRef('a2')],
    // This receipt names no files: an older host, which cannot give them back either.
    attachmentsReadable: false,
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: true,
    inlineEditable: false,
    steerable: false,
    isLocal: true,
  });
  assert.deepEqual(items[2], {
    commandId: 'cmd-legacy',
    textTruncated: false,
    attachmentCount: 0,
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: false,
    inlineEditable: false,
    steerable: false,
    isLocal: false,
  });
});

test('coalesceNativeQueuedTexts, inlineEditable, cross-client edit sync, and canSteerAllQueuedFollowUps', () => {
  assert.equal(coalesceNativeQueuedTexts([]), '');
  assert.equal(coalesceNativeQueuedTexts(['   ', 'Only one']), 'Only one');
  assert.equal(
    coalesceNativeQueuedTexts(['First follow-up', 'Second follow-up']),
    'First follow-up\n\n---\n\nSecond follow-up',
  );

  const session = makeSession({
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
      cancelQueued: true,
      editQueued: true,
      steerAllQueued: true,
    },
  });

  const items = resolveNativeQueuedFollowUps({
    session,
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Stale local text',
    },
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'cmd-local',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Edited from another client',
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-remote-full',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Second queued prompt',
      },
      {
        generation: 'gen-1',
        commandId: 'cmd-remote-truncated',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Truncated preview',
        textTruncated: true,
      },
    ],
    events: [],
  });

  assert.equal(items[0]?.text, 'Edited from another client');
  assert.equal(items[0]?.inlineEditable, true);
  assert.equal(items[1]?.inlineEditable, true);
  // Truncated remote prompts cannot be edited in place to avoid silent data loss.
  assert.equal(items[2]?.inlineEditable, false);

  assert.equal(canSteerAllQueuedFollowUps(session, items), true);
  assert.equal(canSteerAllQueuedFollowUps(session, items.slice(0, 1)), false);
  // Clients without a per-item Steer (the CLI TUI) steer a single queued follow-up too.
  assert.equal(canSteerAllQueuedFollowUps(session, items.slice(0, 1), [], 1), true);
  assert.equal(canSteerAllQueuedFollowUps(session, [], [], 1), false);
  assert.equal(canSteerAllQueuedFollowUps({ ...session, workerManaged: true }, items), false);
  assert.equal(
    canSteerAllQueuedFollowUps(
      { ...session, capabilities: { ...session.capabilities, steerAllQueued: false } },
      items,
    ),
    false,
  );
  assert.equal(canSteerAllQueuedFollowUps(session, items, [{ id: 'req-1' }]), false);

  // If another client edits a local command to a different >4 KiB prompt (prefix mismatch),
  // surface the host preview as truncated and disable inline edit to prevent silent overwrite.
  const crossClientLargeEdit = resolveNativeQueuedFollowUps({
    session,
    localCommand: {
      commandId: 'cmd-local',
      generation: 'gen-1',
      text: 'Original local text',
    },
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'cmd-local',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Different >4KiB prompt from another client',
        textTruncated: true,
      },
    ],
    events: [],
  });
  assert.equal(crossClientLargeEdit[0]?.text, 'Different >4KiB prompt from another client');
  assert.equal(crossClientLargeEdit[0]?.textTruncated, true);
  assert.equal(crossClientLargeEdit[0]?.inlineEditable, false);
});

test('resolveNativeQueuedFollowUps marks every message this client still tracks as its own', () => {
  const queued = (commandId: string): NativeCommandReceipt => ({
    commandId,
    generation: 'gen-1',
    state: 'pending',
    submitted: false,
    accepted: false,
    queued: true,
  });
  const items = resolveNativeQueuedFollowUps({
    session: makeSession({ workerManaged: true }),
    localCommand: [
      { commandId: 'one', generation: 'gen-1', text: 'First' },
      { commandId: 'two', generation: 'gen-1', text: 'Second' },
      { commandId: 'old', generation: 'gen-0', text: 'Replaced generation' },
    ],
    receipts: ['one', 'two', 'old', 'remote'].map(queued),
    events: [],
  });
  assert.deepEqual(
    items.map(({ commandId, text, isLocal, cancelable }) => [commandId, text, isLocal, cancelable]),
    [
      ['one', 'First', true, true],
      ['two', 'Second', true, true],
      ['old', undefined, false, false],
      ['remote', undefined, false, false],
    ],
  );
});

test('compact queued strip shows one header count and only non-default row statuses', () => {
  assert.equal(formatNativeQueuedHeader(3), 'Queued (3)');
  const receipt = (steered: boolean): NativeCommandReceipt => ({
    commandId: steered ? 'steered' : 'waiting',
    generation: 'gen-1',
    state: 'pending',
    submitted: false,
    accepted: false,
    queued: true,
    steered,
    text: 'Prompt',
  });
  const items = resolveNativeQueuedFollowUps({
    session: makeSession(),
    receipts: [receipt(false), receipt(true)],
    events: [],
  });
  assert.deepEqual(items.map(nativeQueuedRowStatus), [undefined, 'Interrupting turn to send next']);
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('sends of a session go out one at a time, in order, and a failed one does not hold up the next', async () => {
  const queue = new NativeSendQueue();
  const started: string[] = [];
  const settle = new Map<string, { resolve: () => void; reject: (cause: Error) => void }>();
  const send = (session: string, id: string) =>
    queue
      .run(session, id, () => {
        started.push(id);
        return new Promise<string>((resolve, reject) =>
          settle.set(id, { resolve: () => resolve(id), reject }),
        );
      })
      .catch((cause: Error) => cause.message);
  const first = send('a', 'one');
  const second = send('a', 'two');
  const third = send('a', 'three');
  void send('b', 'other');
  assert.deepEqual(started, ['one', 'other'], 'sessions do not wait for each other');
  assert.deepEqual(queue.state('two'), { phase: 'waiting' });

  settle.get('one')!.reject(new Error('timed out'));
  assert.equal(await first, 'timed out');
  await tick();
  assert.deepEqual(queue.state('one'), { phase: 'failed', error: 'timed out' });
  assert.deepEqual(started, ['one', 'other', 'two']);

  queue.forget('three');
  settle.get('two')!.resolve();
  assert.equal(await second, 'two');
  assert.equal(await third, undefined, 'forgotten before its turn, so never sent');
  assert.deepEqual(started, ['one', 'other', 'two']);
});

test('the outbox lists messages the host has not reported, each with its own state', async () => {
  const queue = new NativeSendQueue();
  const change = { count: 0 };
  queue.subscribe(() => (change.count += 1));
  await queue
    .run('a', 'failed', () => Promise.reject(new Error('timed out')))
    .catch(() => undefined);
  void queue.run('a', 'sending', () => new Promise(() => undefined));
  assert.ok(change.count > 0);
  const command = (commandId: string, generation = 'gen-1') => ({
    commandId,
    generation,
    text: commandId,
  });
  const items = resolveNativeOutbox({
    session: { generation: 'gen-1' },
    commands: [
      command('failed'),
      command('sending'),
      command('reloaded'),
      command('received'),
      command('old', 'gen-0'),
    ],
    receipts: [
      {
        commandId: 'received',
        generation: 'gen-1',
        state: 'pending',
        submitted: false,
        accepted: false,
      },
    ],
    events: [],
    sends: queue,
  });
  assert.deepEqual(
    items.map((item) => [item.commandId, item.state, item.error]),
    [
      ['failed', 'unconfirmed', 'timed out'],
      ['sending', 'sending', undefined],
      ['reloaded', 'unconfirmed', undefined],
    ],
  );
});

test('a retry shows as waiting at once, and a message counts as unsent until its request goes out', async () => {
  const queue = new NativeSendQueue();
  const failed = () => Promise.reject(new Error('timed out'));
  await queue.run('a', 'one', failed).catch(() => undefined);
  let answer!: () => void;
  const two = queue.run('a', 'two', () => new Promise<void>((resolve) => (answer = resolve)));
  const { revision } = queue;
  const retry = queue.run('a', 'one', async () => undefined);
  assert.ok(queue.revision > revision, 'listeners hear of it before its turn');
  assert.deepEqual(queue.state('one'), { phase: 'waiting' });
  assert.equal(queue.unsent('one'), false, 'its first request may have arrived');

  const notReady = queue.run('a', 'three', failed, async () => {
    throw new Error('the connection changed');
  });
  answer();
  await Promise.all([two, retry]);
  await assert.rejects(notReady, /the connection changed/);
  assert.equal(queue.unsent('three'), true, 'refused before its request');
  queue.forget('three');
  assert.equal(queue.unsent('three'), false);
});
