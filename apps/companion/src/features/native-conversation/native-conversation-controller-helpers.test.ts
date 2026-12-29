import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  InteractiveCardReceipt,
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionInfo,
} from '@farmslot/protocol';
import { nativeHistoryParams } from '@farmslot/protocol/client-cache';

import type { CompanionDraftAttachment } from '../../lib/native-attachments';
import type { NativeWorkerViewTarget } from '../../lib/native-worker-target';

import type { ConversationSnapshot, PendingCommand } from './native-conversation-controller.types';
import {
  buildHistoryQuery,
  buildSetupPrefill,
  buildWorkerSelection,
  buildWorkspaceTargets,
  canStopSession,
  collectSentAttachmentPreviewPatch,
  createPendingCommand,
  formatWorkerLabel,
  reconcileScopedQueuedReceipts,
  reconcileSentCommands,
  resolveConversationNode,
} from './native-conversation-controller-helpers';
import { deriveComposerStatus } from './native-conversation-view-model';

const baseSession: NativeSessionInfo = {
  id: 'sess-1',
  executionNodeId: 'local',
  ownerPrincipalId: 'owner-1',
  profileId: 'personal',
  accountContextId: 'acct-1',
  generation: 'gen-1',
  nativeSessionId: 'native-1',
  hostPid: 1,
  runner: 'codex',
  cwd: '/workspace',
  executable: '/bin/codex',
  version: '1.0',
  mode: 'default',
  accountMode: 'native',
  state: 'idle',
  capabilities: {
    modes: ['default'],
    streaming: true,
    tools: true,
    approvals: true,
    questions: true,
    interrupt: true,
    resume: true,
  },
};

const sampleWorker: NativeWorkerViewTarget = {
  runId: 'run-42',
  contextId: 'ctx-1',
  label: 'Worker #1',
  readOnly: false,
  binding: {
    sessionId: 'sess-1',
    executionNodeId: 'node-a',
    ownerPrincipalId: 'owner-1',
    commandId: 'cmd-root',
    generation: 'gen-1',
    leaseId: 'lease-9',
  },
};

test('buildSetupPrefill returns undefined when no prefill fields are supplied', () => {
  assert.equal(buildSetupPrefill({ sessionId: 's1', executionNodeId: 'local' }), undefined);
  assert.deepEqual(
    buildSetupPrefill({
      executionNodeId: 'spark1',
      prefillCwd: '/repo',
      prefillRunner: 'claude',
      prefillModel: 'opus',
    }),
    {
      executionNodeId: 'spark1',
      cwd: '/repo',
      runner: 'claude',
      model: 'opus',
    },
  );
});

test('resolveConversationNode preserves empty storedNode while normalizing execution node to local', () => {
  assert.deepEqual(resolveConversationNode(undefined), { storedNode: 'local', node: 'local' });
  assert.deepEqual(resolveConversationNode(''), { storedNode: '', node: 'local' });
  assert.deepEqual(resolveConversationNode('spark2'), { storedNode: 'spark2', node: 'spark2' });
});

test('buildWorkerSelection and buildHistoryQuery respect session, owner, and worker pin requirements', () => {
  const selection = buildWorkerSelection(
    { sessionId: 'sess-1', contextId: 'ctx-1', leaseId: 'lease-9', generation: 'gen-1' },
    'local',
  );
  assert.equal(selection.runId, '');
  assert.equal(selection.executionNodeId, 'local');

  assert.equal(buildHistoryQuery(undefined, undefined, 'local', undefined, 'owner-1'), undefined);
  assert.equal(buildHistoryQuery('sess-1', undefined, 'local', undefined, undefined), undefined);
  assert.equal(buildHistoryQuery('sess-1', 'run-42', 'local', undefined, 'owner-1'), undefined);

  const query = buildHistoryQuery('sess-1', 'run-42', 'node-a', sampleWorker, 'owner-1');
  assert.ok(query);
  const parsedTarget = nativeHistoryParams(query.params);
  assert.deepEqual(parsedTarget?.worker, {
    runId: 'run-42',
    contextId: 'ctx-1',
    generation: 'gen-1',
    leaseId: 'lease-9',
  });
});

test('buildWorkspaceTargets enforces session, cwd, and workspace access rules', () => {
  assert.deepEqual(buildWorkspaceTargets(undefined, 'local', '/repo', undefined, 'farm'), {});
  assert.deepEqual(buildWorkspaceTargets('sess-1', 'local', undefined, undefined, 'farm'), {});
  assert.deepEqual(buildWorkspaceTargets('sess-1', 'local', '/repo', undefined, 'none'), {
    workspace: undefined,
    turnDiffs: undefined,
  });

  const nativeAllowed = buildWorkspaceTargets('sess-1', 'local', '/repo', undefined, 'native');
  assert.equal(nativeAllowed.workspace?.cwd, '/repo');
  assert.equal(nativeAllowed.turnDiffs, undefined);

  const farmAllowed = buildWorkspaceTargets('sess-1', 'local', '/repo', undefined, 'farm');
  assert.equal(farmAllowed.workspace?.cwd, '/repo');
  assert.equal(farmAllowed.turnDiffs?.cwd, '/repo');
});

test('reconcileScopedQueuedReceipts promotes settled queued cards and removes failed ones without mutating foreign scopes', () => {
  const receipts: Record<string, InteractiveCardReceipt> = {
    'local:sess-1:card-promote': { phase: 'queued', commandId: 'cmd-1', summary: 'Approve' },
    'local:sess-1:card-drop': { phase: 'queued', commandId: 'cmd-2', summary: 'Reject' },
    'local:sess-1:card-keep': { phase: 'submitted', summary: 'Already done' },
    'local:sess-2:card-other': { phase: 'queued', commandId: 'cmd-2', summary: 'Other session' },
  };
  const commands: NativeCommandReceipt[] = [
    {
      commandId: 'cmd-1',
      generation: 'gen-1',
      state: 'accepted',
      submitted: true,
      accepted: true,
    },
    {
      commandId: 'cmd-2',
      generation: 'gen-1',
      state: 'failed',
      submitted: false,
      accepted: false,
      outcome: 'failed',
    },
  ];
  const events: NativeSessionEvent[] = [];

  const noop = reconcileScopedQueuedReceipts(receipts, ':', commands, events);
  assert.equal(noop.changed, false);
  assert.equal(noop.next, receipts);

  const result = reconcileScopedQueuedReceipts(receipts, 'local:sess-1', commands, events);
  assert.equal(result.changed, true);
  assert.deepEqual(result.promoted, [
    ['local:sess-1:card-promote', { phase: 'submitted', summary: 'Approve' }],
  ]);
  assert.deepEqual(result.removed, ['local:sess-1:card-drop']);
  assert.equal(result.next['local:sess-1:card-drop'], undefined);
  assert.deepEqual(result.next['local:sess-1:card-promote'], {
    phase: 'submitted',
    summary: 'Approve',
  });
  assert.deepEqual(result.next['local:sess-2:card-other'], receipts['local:sess-2:card-other']);
});

test('createPendingCommand builds composer and card commands with optional attachments', () => {
  const composerCmd = createPendingCommand(
    { sessionId: 'sess-1', executionNodeId: 'local' },
    'gen-1',
    'Hello',
    [
      {
        attachmentId: 'att-1',
        kind: 'image',
        filename: 'shot.png',
        mimeType: 'image/png',
        byteLength: 128,
      },
    ],
  );
  assert.match(composerCmd.commandId, /^mobile-/);
  assert.equal(composerCmd.origin, undefined);
  assert.deepEqual(composerCmd.attachments, [{ attachmentId: 'att-1' }]);
  assert.equal(composerCmd.attachmentRefs?.length, 1);

  const cardCmd = createPendingCommand(
    { sessionId: 'sess-1', executionNodeId: 'local' },
    'gen-1',
    'Confirm',
    undefined,
    'card',
  );
  assert.equal(cardCmd.origin, 'card');
  assert.equal(cardCmd.attachments, undefined);
});

test('collectSentAttachmentPreviewPatch excludes data URIs and empty previews', () => {
  const attachments: CompanionDraftAttachment[] = [
    {
      attachmentId: 'a1',
      kind: 'image',
      filename: 'one.png',
      mimeType: 'image/png',
      byteLength: 10,
      base64: '',
      status: 'uploaded',
      progress: 1,
      previewUri: 'file:///cache/one.png',
    },
    {
      attachmentId: 'a2',
      kind: 'image',
      filename: 'two.png',
      mimeType: 'image/png',
      byteLength: 10,
      base64: '',
      status: 'uploaded',
      progress: 1,
      previewUri: 'data:image/png;base64,AAA',
    },
    {
      attachmentId: 'a3',
      kind: 'document',
      filename: 'notes.txt',
      mimeType: 'text/plain',
      byteLength: 10,
      base64: '',
      status: 'uploaded',
      progress: 1,
    },
  ];
  assert.deepEqual(collectSentAttachmentPreviewPatch(attachments), {
    a1: 'file:///cache/one.png',
  });
});

test('formatWorkerLabel and canStopSession handle boundary conditions', () => {
  const snapshot: ConversationSnapshot = {
    session: baseSession,
    cursor: 500,
    hasMore: false,
    commands: [],
    pendingRequests: [],
    events: [],
    historyBefore: 420,
    truncated: false,
    retainedBytes: 0,
    historyRead: { pageReadCount: 0, pageAfters: [] },
    omissions: [{ anchorSequence: 119, after: 120, through: 200 }],
    scope: { leaseId: 'lease-9', startAfter: 50, endAt: 500, released: true },
  };

  assert.equal(formatWorkerLabel(undefined, snapshot), undefined);
  assert.equal(formatWorkerLabel(sampleWorker, snapshot), 'Worker #1 · Task history');
  assert.equal(
    formatWorkerLabel(sampleWorker, {
      ...snapshot,
      scope: { leaseId: 'lease-9', startAfter: 0, endAt: 500, released: false },
    }),
    'Worker #1',
  );

  assert.equal(canStopSession(true, { ...baseSession, state: 'running' }, false), true);
  assert.equal(canStopSession(true, { ...baseSession, state: 'waiting' }, false), true);
  assert.equal(canStopSession(true, { ...baseSession, state: 'idle' }, false), false);
  assert.equal(canStopSession(true, { ...baseSession, state: 'running' }, true), false);
  assert.equal(canStopSession(false, { ...baseSession, state: 'running' }, false), false);
});

test('deriveComposerStatus blocks sending while uploading and hides pendingText once shown in transcript', () => {
  const pending = createPendingCommand(
    { sessionId: 'sess-1', executionNodeId: 'local' },
    'gen-1',
    'Queued prompt',
  );
  const uploadingAttachment: CompanionDraftAttachment = {
    attachmentId: 'a1',
    kind: 'image',
    filename: 'shot.png',
    mimeType: 'image/png',
    byteLength: 100,
    base64: 'AA==',
    status: 'uploading',
    progress: 0.5,
  };

  const whileUploading = deriveComposerStatus({
    session: baseSession,
    snapshot: undefined,
    events: [],
    pending: [],
    attachments: [uploadingAttachment],
    pastes: [],
    draft: 'Hi',
    writable: true,
    busy: false,
  });
  assert.equal(whileUploading.canSendInput, true);
  assert.equal(whileUploading.canSend, false);

  const readyWithAttachmentOnly = deriveComposerStatus({
    session: baseSession,
    snapshot: undefined,
    events: [],
    pending: [],
    attachments: [{ ...uploadingAttachment, status: 'uploaded', progress: 1 }],
    pastes: [],
    draft: '   ',
    writable: true,
    busy: false,
  });
  assert.equal(readyWithAttachmentOnly.canSend, true);

  const pasteOnly = deriveComposerStatus({
    session: baseSession,
    snapshot: undefined,
    events: [],
    pending: [],
    attachments: [],
    pastes: [{ id: 'p1', text: 'a wall of logs' }],
    draft: '',
    writable: true,
    busy: false,
  });
  assert.equal(pasteOnly.canSend, true);

  const pendingHidden = deriveComposerStatus({
    session: baseSession,
    snapshot: undefined,
    events: [
      {
        sequence: 1,
        type: 'command.submitted',
        commandId: pending.commandId,
        generation: 'gen-1',
        sessionId: 'sess-1',
        at: '2026-12-06T00:00:00Z',
        text: 'Queued prompt',
      },
    ],
    pending: [pending],
    attachments: [],
    pastes: [],
    draft: '',
    writable: true,
    busy: false,
  });
  assert.equal(pendingHidden.pendingText, undefined);
  assert.equal(pendingHidden.canSendInput, true, 'a message on its way does not hold the next');
});

const sent = (text: string, origin?: 'card') =>
  createPendingCommand(
    { sessionId: 'sess-1', executionNodeId: 'local' },
    'gen-1',
    text,
    undefined,
    origin,
  );
const receiptFor = (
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
const snapshotWith = (commands: NativeCommandReceipt[], events: NativeSessionEvent[] = []) => ({
  session: { ...baseSession, state: 'running' as const },
  commands,
  events,
});

test('a message steered into a running command frees the composer before the command ends', () => {
  const pending = sent('Also check the logs');
  // Claude takes a steer only when its tool call ends: submitted and shown, not accepted yet.
  const receipt = receiptFor(pending.commandId, {
    state: 'unknown',
    submitted: true,
    steered: true,
  });
  const shown: NativeSessionEvent = {
    sequence: 1,
    type: 'command.submitted',
    commandId: pending.commandId,
    generation: 'gen-1',
    sessionId: 'sess-1',
    at: '2026-12-13T00:00:00Z',
    text: pending.text,
  };
  assert.equal(
    reconcileSentCommands({ pending: [pending], queued: [], snapshot: snapshotWith([receipt]) }),
    undefined,
  );
  assert.deepEqual(
    reconcileSentCommands({
      pending: [pending],
      queued: [],
      snapshot: snapshotWith([receipt], [shown]),
    }),
    { pending: [], queued: [], returned: [] },
  );
});

test('queued messages free the composer and keep their text until the host settles them', () => {
  const first = sent('First follow-up');
  const second = sent('Second follow-up');
  const queued = (commandId: string) => receiptFor(commandId, { queued: true });
  const afterFirst = reconcileSentCommands({
    pending: [first],
    queued: [],
    snapshot: snapshotWith([queued(first.commandId)]),
  });
  assert.deepEqual(afterFirst, { pending: [], queued: [first], returned: [] });
  // The next message is unconfirmed: it stays in the outbox.
  assert.equal(
    reconcileSentCommands({
      pending: [second],
      queued: [first],
      snapshot: snapshotWith([queued(first.commandId)]),
    }),
    undefined,
  );
  const both = snapshotWith([queued(first.commandId), queued(second.commandId)]);
  assert.deepEqual(reconcileSentCommands({ pending: [second], queued: [first], snapshot: both }), {
    pending: [],
    queued: [first, second],
    returned: [],
  });
  assert.equal(
    reconcileSentCommands({ pending: [], queued: [first, second], snapshot: both }),
    undefined,
  );
});

test('a queued message the host drops unseen returns its text, except a card reply', () => {
  const typed = sent('Typed follow-up');
  const card = sent('Approve option A', 'card');
  const dropped = (commandId: string) => receiptFor(commandId, { state: 'failed' });
  assert.deepEqual(
    reconcileSentCommands({
      pending: [],
      queued: [typed, card],
      snapshot: snapshotWith([dropped(typed.commandId), dropped(card.commandId)]),
    }),
    { pending: [], queued: [], returned: ['Typed follow-up'] },
  );
  // Submitted before it failed: the conversation shows it, so nothing goes back.
  assert.deepEqual(
    reconcileSentCommands({
      pending: [],
      queued: [typed],
      snapshot: snapshotWith([receiptFor(typed.commandId, { state: 'failed', submitted: true })]),
    }),
    { pending: [], queued: [], returned: [] },
  );
});

test('an edit made by another client is what comes back when the message is cancelled', () => {
  const original = sent('Check the Android build');
  const queued = (text: string, textTruncated?: true) =>
    snapshotWith([receiptFor(original.commandId, { queued: true, text, textTruncated })]);
  const cancelled = snapshotWith([
    receiptFor(original.commandId, { state: 'failed', outcome: 'cancelled' }),
  ]);
  const step = (tracked: PendingCommand[], snapshot: typeof cancelled) =>
    reconcileSentCommands({ pending: [], queued: tracked, snapshot });

  const edited = step([original], queued('Check the iOS build'));
  assert.ok(edited);
  assert.equal(step(edited.queued, queued('Check the iOS build')), undefined, 'kept once');
  assert.deepEqual(step(edited.queued, cancelled)?.returned, ['Check the iOS build']);

  const restored = step(edited.queued, queued(original.text));
  assert.deepEqual(restored?.queued, [original], 'changed back');

  // The host shows only the start of a long text. Ours is whole while it still matches.
  assert.equal(step([original], queued('Check the', true)), undefined);
  const longEdit = step([original], queued('Rewrite the', true));
  assert.match(step(longEdit?.queued ?? [], cancelled)?.returned[0] ?? '', /^Rewrite the\n\n\[/);
});

test('text returned during another send waits until that send has replaced the draft', () => {
  const first = sent('First follow-up');
  const input = {
    pending: [],
    queued: [first],
    snapshot: snapshotWith([receiptFor(first.commandId, { state: 'failed' })]),
  };
  assert.equal(reconcileSentCommands({ ...input, sending: true }), undefined);
  assert.deepEqual(reconcileSentCommands({ ...input, sending: false })?.returned, [first.text]);
  // Without returned text a send does not hold anything back.
  const second = sent('Second follow-up');
  assert.deepEqual(
    reconcileSentCommands({
      pending: [second],
      queued: [],
      snapshot: snapshotWith([receiptFor(second.commandId, { queued: true })]),
      sending: true,
    })?.queued,
    [second],
  );
});

test('each message of the outbox is reconciled on its own, in the order it was sent', () => {
  const [first, second, third] = [sent('one'), sent('two'), sent('three')];
  const queuedSecond = snapshotWith([receiptFor(second.commandId, { queued: true })]);
  assert.deepEqual(
    reconcileSentCommands({ pending: [first, second, third], queued: [], snapshot: queuedSecond }),
    { pending: [first, third], queued: [second], returned: [] },
    'an unanswered first message does not hold back the ones after it',
  );
  const dropped = snapshotWith([receiptFor(first.commandId, { state: 'failed' })]);
  assert.deepEqual(
    reconcileSentCommands({ pending: [first, second], queued: [], snapshot: dropped }),
    { pending: [second], queued: [], returned: ['one'] },
  );
});

test('a message that never left comes back when the session moves to a new generation', () => {
  const [issued, waiting] = [sent('issued'), sent('waiting')];
  const snapshot = {
    ...snapshotWith([]),
    session: { ...baseSession, generation: 'gen-2', state: 'running' as const },
  };
  assert.deepEqual(
    reconcileSentCommands({
      pending: [issued, waiting],
      queued: [],
      snapshot,
      unsent: (commandId) => commandId === waiting.commandId,
    }),
    { pending: [], queued: [], returned: ['waiting'] },
  );
});

test('the transcript shows the first message the host has and the conversation does not', () => {
  const [unreported, submitted] = [sent('unreported'), sent('submitted')];
  const status = deriveComposerStatus({
    session: baseSession,
    snapshot: snapshotWith([receiptFor(submitted.commandId, { submitted: true })]),
    events: [],
    pending: [unreported, submitted],
    attachments: [],
    pastes: [],
    draft: 'next',
    writable: true,
    busy: false,
  });
  assert.equal(status.pendingText, 'submitted');
  assert.equal(status.canSend, true);
});
