import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeCommandReceipt, NativeSessionInfo } from '../src/index.js';
import {
  boundNativeQueuedReceiptText,
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedTruncatedNotice,
  isNativeReceiptActivelyQueued,
  NATIVE_QUEUED_FALLBACK_LABEL,
  NATIVE_QUEUED_TEXT_MAX_BYTES,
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
    },
    {
      generation: 'gen-1',
      commandId: 'cmd-local',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'truncated-from-host',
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
      attachments: [{ id: 'a1' }, { id: 'a2' }],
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
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: false,
    steerable: true,
    isLocal: false,
  });
  assert.deepEqual(items[1], {
    commandId: 'cmd-local',
    text: 'Full local prompt text',
    textTruncated: false,
    attachmentCount: 2,
    deliveryLabel: 'Queued for the next turn',
    cancelable: true,
    editable: true,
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
    steerable: false,
    isLocal: false,
  });
});
