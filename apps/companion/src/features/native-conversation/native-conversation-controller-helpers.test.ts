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

import type { ConversationSnapshot } from './native-conversation-controller.types';
import {
  buildHistoryQuery,
  buildSetupPrefill,
  buildWorkerSelection,
  buildWorkspaceTargets,
  canStopSession,
  collectSentAttachmentPreviewPatch,
  computeReadSavedStart,
  createPendingCommand,
  formatWorkerLabel,
  reconcileScopedQueuedReceipts,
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

test('computeReadSavedStart, formatWorkerLabel, and canStopSession handle boundary conditions', () => {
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

  assert.equal(computeReadSavedStart(snapshot, 77), 77);
  assert.equal(computeReadSavedStart(snapshot), 120);
  assert.equal(computeReadSavedStart({ ...snapshot, omissions: [] }), 220);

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
    pending: undefined,
    attachments: [uploadingAttachment],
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
    pending: undefined,
    attachments: [{ ...uploadingAttachment, status: 'uploaded', progress: 1 }],
    draft: '   ',
    writable: true,
    busy: false,
  });
  assert.equal(readyWithAttachmentOnly.canSend, true);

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
    pending,
    attachments: [],
    draft: '',
    writable: true,
    busy: false,
  });
  assert.equal(pendingHidden.pendingText, undefined);
  assert.equal(pendingHidden.canSendInput, false);
});
