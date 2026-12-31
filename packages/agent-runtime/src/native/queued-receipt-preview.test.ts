import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { NativeCommandReceipt, NativeSessionInfo } from '@farmslot/protocol';
import { NATIVE_QUEUED_TEXT_MAX_BYTES } from '@farmslot/protocol/native-session-models/queued-followups';

import { toPassiveCommandReceipt, toPublicCommandReceipt } from './manager/command-receipts.js';
import type { StoredCommand } from './manager/types.js';
import { NativeConversationJournal } from './conversation.js';
import { allEvents, setup, testRepository, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';

const SESSION_ID = '22222222-3333-4444-8555-666666666666';

const IMAGE_REF = {
  attachmentId: 'att-1',
  filename: 'shot.png',
  mimeType: 'image/png' as const,
  kind: 'image' as const,
  byteLength: 4,
};

function makeStoredCommand(overrides: Partial<StoredCommand> = {}): StoredCommand {
  return {
    generation: 'gen-1',
    commandId: 'cmd-1',
    state: 'pending',
    submitted: false,
    accepted: false,
    queued: true,
    text: 'Check failing unit tests after this turn',
    ...overrides,
  };
}

test('toPublicCommandReceipt includes bounded text and attachments only while actively queued', () => {
  const shortQueued = toPublicCommandReceipt(
    makeStoredCommand({
      attachments: [{ attachmentId: 'att-1' }, { attachmentId: 'att-2' }],
      attachmentRefs: [IMAGE_REF, { ...IMAGE_REF, attachmentId: 'att-2' }],
      leaseId: 'lease-secret',
    }),
  );
  assert.equal(shortQueued.text, 'Check failing unit tests after this turn');
  assert.equal(shortQueued.textTruncated, undefined);
  assert.equal(shortQueued.attachmentCount, 2);
  assert.deepEqual(shortQueued.attachmentRefs, [
    IMAGE_REF,
    { ...IMAGE_REF, attachmentId: 'att-2' },
  ]);
  assert.equal('attachments' in shortQueued, false);
  assert.equal('leaseId' in shortQueued, false);

  const oversized = toPublicCommandReceipt(
    makeStoredCommand({
      commandId: 'cmd-large',
      text: '🧪'.repeat(1500),
    }),
  );
  assert.equal(oversized.textTruncated, true);
  assert.ok(oversized.text);
  assert.ok(Buffer.byteLength(oversized.text, 'utf8') <= NATIVE_QUEUED_TEXT_MAX_BYTES);
  assert.equal(oversized.text, '🧪'.repeat(1024));

  const attachmentOnly = toPublicCommandReceipt(
    makeStoredCommand({
      commandId: 'cmd-att-only',
      text: '   ',
      attachments: [{ attachmentId: 'att-1' }],
    }),
  );
  assert.equal(attachmentOnly.text, undefined);
  assert.equal(attachmentOnly.attachmentCount, 1);
  assert.equal('attachmentRefs' in attachmentOnly, false, 'queued by an older host');

  for (const settled of [
    makeStoredCommand({ queued: false, submitted: true, state: 'unknown' }),
    makeStoredCommand({ queued: false, submitted: true, accepted: true, state: 'completed' }),
    makeStoredCommand({ queued: false, submitted: false, state: 'failed', outcome: 'cancelled' }),
    makeStoredCommand({ queued: true, submitted: false, state: 'failed' }),
    makeStoredCommand({ queued: true, submitted: true, state: 'pending' }),
  ]) {
    const projected = toPublicCommandReceipt({
      ...settled,
      attachments: [{ attachmentId: 'att-1' }],
      attachmentRefs: [IMAGE_REF],
    });
    assert.equal('attachmentRefs' in projected, false);
    assert.equal('text' in projected, false);
    assert.equal('textTruncated' in projected, false);
    assert.equal('attachmentCount' in projected, false);
    assert.equal('attachments' in projected, false);
  }
});

test('toPassiveCommandReceipt never exposes queued prompt text or attachment metadata', () => {
  const passive = toPassiveCommandReceipt(
    makeStoredCommand({
      text: 'secret queued text',
      textTruncated: true,
      attachmentCount: 2,
      attachments: [{ attachmentId: 'att-1' }],
      attachmentRefs: [IMAGE_REF],
      leaseId: 'lease-1',
    }),
  );
  assert.equal('text' in passive, false);
  assert.equal('textTruncated' in passive, false);
  assert.equal('attachmentCount' in passive, false);
  assert.equal('attachmentRefs' in passive, false);
  assert.equal('attachments' in passive, false);
  assert.equal('leaseId' in passive, false);
});

test('manager exposes bounded queued text on read/conversation, strips on cancel/completion, and keeps commandStatus passive', async () => {
  const fixture = setup();
  const { repo } = testRepository();
  const manager = new NativeSessionManager(fixture.root);
  const events = () => allEvents(manager, session.id);
  const session = await manager.create('owner', { runner: 'codex', cwd: repo });
  try {
    await manager.send('owner', session.id, 'first', 'first');
    await until(() => events().some((event) => event.type === 'turn.started'));

    const largeText = `${'Inspect queued follow-up line\n'.repeat(220)}TAIL`;
    const queuedOne = await manager.send('owner', session.id, 'queued-cancel', largeText);
    const queuedTwo = await manager.send('owner', session.id, 'queued-run', 'Run lint next');
    assert.equal(queuedOne.queued, true);
    assert.equal(queuedTwo.queued, true);

    const readWhileQueued = manager.read('owner', session.id);
    const cancelReceipt = readWhileQueued.commands.find(
      (item) => item.commandId === 'queued-cancel',
    );
    const runReceipt = readWhileQueued.commands.find((item) => item.commandId === 'queued-run');
    assert.equal(cancelReceipt?.queued, true);
    assert.equal(cancelReceipt?.textTruncated, true);
    assert.ok(cancelReceipt?.text && cancelReceipt.text.startsWith('Inspect queued follow-up'));
    assert.ok(Buffer.byteLength(cancelReceipt.text, 'utf8') <= NATIVE_QUEUED_TEXT_MAX_BYTES);
    assert.equal(runReceipt?.text, 'Run lint next');
    assert.equal(runReceipt?.textTruncated, undefined);

    const liveConversation = manager.conversation('owner', session.id).resume();
    assert.equal(liveConversation.kind, 'reset');
    const liveRunReceipt = liveConversation.snapshot.commands.find(
      (item) => item.commandId === 'queued-run',
    );
    assert.equal(liveRunReceipt?.text, 'Run lint next');

    // NativeCommandObservation via commandStatus MUST stay passive-safe without prompt text.
    const observed = manager.commandStatus('owner', session.id, 'queued-run');
    assert.equal(observed.receipt?.queued, true);
    assert.equal('text' in (observed.receipt ?? {}), false);

    // Cancelling drops queued preview metadata immediately.
    const cancelled = manager.cancelCommand('owner', session.id, 'queued-cancel');
    assert.equal(cancelled.outcome, 'cancelled');
    assert.equal('text' in cancelled, false);
    assert.equal('textTruncated' in cancelled, false);
    const readAfterCancel = manager.read('owner', session.id);
    const cancelledInRead = readAfterCancel.commands.find(
      (item) => item.commandId === 'queued-cancel',
    );
    assert.equal('text' in (cancelledInRead ?? {}), false);

    // Once submitted and completed, queued preview text is omitted to keep receipts compact.
    await until(() =>
      events().some(
        (event) => event.type === 'command.submitted' && event.commandId === 'queued-run',
      ),
    );
    const readAfterSubmit = manager.read('owner', session.id);
    const submittedInRead = readAfterSubmit.commands.find(
      (item) => item.commandId === 'queued-run',
    );
    assert.equal(submittedInRead?.submitted, true);
    assert.equal('text' in (submittedInRead ?? {}), false);
  } finally {
    for (const item of manager.list('owner')) await manager.close('owner', item.id);
    fixture.restore();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('NativeConversationJournal 96 KiB metadata budget retains 4 KiB active queued receipts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'native-queued-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  const info: NativeSessionInfo = {
    id: SESSION_ID,
    generation: 'gen-budget',
    hostPid: process.pid,
    processStopped: true,
    runner: 'codex',
    nativeSessionId: SESSION_ID,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'default',
    cwd: root,
    executable: 'codex',
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    state: 'running',
  };

  const completed = Array.from({ length: 80 }, (_, index) =>
    toPublicCommandReceipt(
      makeStoredCommand({
        generation: info.generation,
        commandId: `done-${index}`,
        state: 'completed',
        queued: false,
        submitted: true,
        accepted: true,
        text: 'historical completed prompt text that must not appear on receipt',
      }),
    ),
  );
  const queued = Array.from({ length: 5 }, (_, index) =>
    toPublicCommandReceipt(
      makeStoredCommand({
        generation: info.generation,
        commandId: `queued-${index}`,
        text: `Queued #${index}: ${'x'.repeat(5000)}`,
        attachments: [{ attachmentId: `att-${index}` }],
      }),
    ),
  );

  const journal = new NativeConversationJournal('host-gen');
  journal.commit({
    session: info,
    events: [],
    cursor: 0,
    hasMore: false,
    commands: [...completed, ...queued],
    pendingRequests: [],
  });
  const resumed = journal.resume();
  assert.equal(resumed.kind, 'reset');
  assert.equal(resumed.snapshot.metadataOmitted, undefined);
  assert.equal(resumed.snapshot.commands.length, 85);
  for (let index = 0; index < 5; index++) {
    const found: NativeCommandReceipt | undefined = resumed.snapshot.commands.find(
      (item) => item.commandId === `queued-${index}`,
    );
    assert.ok(found);
    assert.equal(found.textTruncated, true);
    assert.equal(found.attachmentCount, 1);
    assert.ok(found.text);
    assert.ok(found.text.startsWith(`Queued #${index}: `));
    assert.ok(Buffer.byteLength(found.text, 'utf8') <= NATIVE_QUEUED_TEXT_MAX_BYTES);
  }

  // Replaying from a journal with queued receipts also omits completed text while keeping active queued previews.
  writeFileSync(
    join(stateDir, `${SESSION_ID}.journal`),
    `${JSON.stringify({
      info: { ...info, state: 'closed' },
      context: {},
      commands: [
        makeStoredCommand({
          generation: info.generation,
          commandId: 'done-0',
          state: 'completed',
          queued: false,
          submitted: true,
          accepted: true,
          text: 'completed text',
        }),
      ],
    })}\n`,
    { mode: 0o600 },
  );
  const reloaded = new NativeSessionManager(stateDir);
  const replayedReceipt = reloaded.read('owner', SESSION_ID).commands[0];
  assert.equal('text' in (replayedReceipt ?? {}), false);

  // 30 oversized (4 KiB) queued receipts overflow the 96 KiB metadata budget for full text,
  // so boundedMetadata compacts older preview text instead of dropping queued receipts or losing FIFO order.
  const manyQueued = Array.from({ length: 30 }, (_, index) =>
    toPublicCommandReceipt(
      makeStoredCommand({
        generation: info.generation,
        commandId: `overflow-${index}`,
        text: `Overflow #${index}: ${'z'.repeat(5000)}`,
        attachments: [{ attachmentId: `att-${index}` }],
        attachmentRefs: [IMAGE_REF],
      }),
    ),
  );
  const overflowJournal = new NativeConversationJournal('host-gen');
  overflowJournal.commit({
    session: info,
    events: [],
    cursor: 0,
    hasMore: false,
    commands: manyQueued,
    pendingRequests: [],
  });
  const overflowResumed = overflowJournal.resume();
  assert.equal(overflowResumed.kind, 'reset');
  assert.equal(overflowResumed.snapshot.metadataOmitted, undefined);
  assert.equal(overflowResumed.snapshot.commands.length, 30);
  // Oldest queued item stays first in FIFO order (even when its preview text was stripped for budget).
  assert.equal(overflowResumed.snapshot.commands[0]?.commandId, 'overflow-0');
  assert.equal(overflowResumed.snapshot.commands[0]?.queued, true);
  assert.equal(overflowResumed.snapshot.commands[0]?.attachmentCount, 1);
  assert.equal(overflowResumed.snapshot.commands[0]?.text, undefined);
  assert.equal(overflowResumed.snapshot.commands[0]?.attachmentRefs, undefined);
  assert.deepEqual(overflowResumed.snapshot.commands[29]?.attachmentRefs, [IMAGE_REF]);
  // Newest queued item keeps its full bounded 4 KiB preview.
  assert.ok(overflowResumed.snapshot.commands[29]?.text?.startsWith('Overflow #29: '));

  // Worker-managed sessions never expose queued prompt text on readSession either.
  const workerDir = join(root, 'worker-state');
  mkdirSync(workerDir, { mode: 0o700 });
  writeFileSync(
    join(workerDir, `${SESSION_ID}.journal`),
    `${JSON.stringify({
      info: { ...info, state: 'closed', workerManaged: true, workerLeaseId: 'lease-worker' },
      context: {},
      commands: [
        makeStoredCommand({
          generation: info.generation,
          commandId: 'worker-queued',
          text: 'private worker instruction',
        }),
      ],
    })}\n`,
    { mode: 0o600 },
  );
  const workerManager = new NativeSessionManager(workerDir);
  const workerReceipt = workerManager.read('owner', SESSION_ID).commands[0];
  assert.equal(workerReceipt?.queued, true);
  assert.equal('text' in (workerReceipt ?? {}), false);
});
