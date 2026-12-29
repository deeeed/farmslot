import assert from 'node:assert/strict';
import test from 'node:test';

import { Methods, type NativeCommandReceipt, type NativeSessionInfo } from '@farmslot/protocol';
import {
  canSteerAllQueuedFollowUps,
  resolveNativeOutbox,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';

import {
  activeQueuedEdit,
  cancelQueuedEdit,
  isSteeringAllQueued,
  type QueuedEffectsHost,
  saveQueuedEdit,
  startQueuedEdit,
  steerAllQueuedFollowUps,
  updateQueuedEditDraft,
} from './native-session-view/native-session-view-queued-effects.js';
import { renderQueuedFollowUpsStrip, renderSteerWaitingNote } from './native-queued-controls-ui.js';

function litText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(litText).join('');
  if (value && typeof value === 'object' && 'strings' in value && 'values' in value) {
    const { strings, values } = value as { strings: readonly string[]; values: readonly unknown[] };
    return strings.map((part, index) => part + litText(values[index])).join('');
  }
  return '';
}

function makeSession(overrides: Partial<NativeSessionInfo> = {}): NativeSessionInfo {
  return {
    id: 'session-1',
    generation: 'gen-1',
    hostPid: 123,
    runner: 'claude',
    nativeSessionId: 'native-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/repo',
    executable: 'claude',
    version: '1.0.0',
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
      cancelQueued: true,
      editQueued: true,
      steerAllQueued: true,
    },
    ...overrides,
  };
}

test('compact queue header shows Queued (N); Steer all (N) renders only when queued.length >= 2', () => {
  const session = makeSession();
  const single = resolveNativeQueuedFollowUps({
    session,
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'q-1',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'First message',
      },
    ],
    events: [],
  });

  const singleMarkup = litText(
    renderQueuedFollowUpsStrip({
      items: single,
      disabled: false,
      onCancel: () => {},
      onEditStart: () => {},
      onSteerAll: () => {},
    }),
  );
  assert.match(singleMarkup, /data-testid="native-queued-header"/);
  assert.match(singleMarkup, /Queued \(1\)/);
  assert.doesNotMatch(singleMarkup, /data-testid="native-queued-steer-all"/);
  assert.doesNotMatch(singleMarkup, /class="queued-badge"/);
  assert.doesNotMatch(singleMarkup, /Queued for the next turn/);
  assert.match(singleMarkup, /data-testid="native-queued-edit"/);
  assert.match(singleMarkup, /data-testid="native-queued-cancel"/);

  const pair = resolveNativeQueuedFollowUps({
    session,
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'q-1',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'First message',
      },
      {
        generation: 'gen-1',
        commandId: 'q-2',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Second message',
      },
    ],
    events: [],
  });
  assert.equal(canSteerAllQueuedFollowUps(session, pair), true);

  const pairMarkup = litText(
    renderQueuedFollowUpsStrip({
      items: pair,
      disabled: false,
      onCancel: () => {},
      onEditStart: () => {},
      onSteerAll: () => {},
      onClearAll: () => {},
    }),
  );
  assert.match(pairMarkup, /data-testid="native-queued-header"/);
  assert.match(pairMarkup, /Queued \(2\)/);
  assert.match(pairMarkup, /data-testid="native-queued-steer-all"/);
  assert.match(pairMarkup, /Steer all \(2\)/);
  assert.match(pairMarkup, /Interrupt current turn and send all queued messages together/);
  assert.match(pairMarkup, /data-testid="native-queued-clear-all"/);
});

test('inline edit renders textarea, save/cancel controls, and inline error banner', () => {
  const session = makeSession();
  const items = resolveNativeQueuedFollowUps({
    session,
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'q-1',
        state: 'pending',
        submitted: false,
        accepted: false,
        queued: true,
        text: 'Original prompt',
      },
    ],
    events: [],
  });

  const markup = litText(
    renderQueuedFollowUpsStrip({
      items,
      disabled: false,
      editState: {
        commandId: 'q-1',
        draft: 'Edited prompt text',
        saving: false,
        error: 'Queued message already started or was removed',
      },
      onCancel: () => {},
      onEditDraftChange: () => {},
      onEditSave: () => {},
      onEditCancel: () => {},
    }),
  );
  assert.match(markup, /data-testid="native-queued-edit-input"/);
  assert.match(markup, /data-testid="native-queued-edit-save"/);
  assert.match(markup, /data-testid="native-queued-edit-cancel"/);
  assert.match(
    markup,
    /data-testid="native-queued-edit-error"[^>]*>[\s\S]*Queued message already started or was removed/,
  );
});

test('queued effects: saveQueuedEdit, cancelQueuedEdit, conflict error handling, and steerAllQueuedFollowUps', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let nextError: Error | undefined;
  const session = makeSession();
  const receipts: NativeCommandReceipt[] = [
    {
      generation: 'gen-1',
      commandId: 'q-1',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'Original first',
    },
    {
      generation: 'gen-1',
      commandId: 'q-2',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
      text: 'Second follow-up',
    },
  ];
  const host: QueuedEffectsHost = {
    session,
    connected: true,
    inputAllowed: true,
    busy: false,
    error: '',
    revision: 1,
    receipts,
    queuedCommands: [
      {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        generation: session.generation,
        commandId: 'q-1',
        text: 'Original first',
      },
    ],
    queuedEdit: undefined,
    steeringAllRevision: undefined,
    sessionKey: (suffix: string) => `native:${suffix}`,
    schedule: () => {},
    api: {
      request: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
        const record = (params ?? {}) as Record<string, unknown>;
        calls.push({ method, params: record });
        if (nextError) {
          const err = nextError;
          nextError = undefined;
          throw err;
        }
        if (method === Methods.NATIVE_SESSION_EDIT_QUEUED) {
          return {
            receipt: {
              ...receipts[0],
              text: String(record.text),
            },
          } as T;
        }
        return {
          steered: true,
          count: 2,
          mergedCommandIds: ['q-1', 'q-2'],
          commandId: 'combined-1',
        } as T;
      },
    },
  };

  const items = resolveNativeQueuedFollowUps({
    session,
    localCommand: host.queuedCommands,
    receipts: host.receipts,
    events: [],
  });

  // Start edit, modify draft, cancel restores cleanly.
  startQueuedEdit(host, items[0]!);
  assert.equal(activeQueuedEdit(host)?.draft, 'Original first');
  updateQueuedEditDraft(host, 'Transient edit');
  assert.equal(activeQueuedEdit(host)?.draft, 'Transient edit');
  cancelQueuedEdit(host);
  assert.equal(activeQueuedEdit(host), undefined);

  // Start edit and save successfully: updates RPC, the queued local copy, and optimistic receipt.
  startQueuedEdit(host, items[0]!);
  updateQueuedEditDraft(host, 'Updated first prompt');
  await saveQueuedEdit(host);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, Methods.NATIVE_SESSION_EDIT_QUEUED);
  assert.equal(calls[0]?.params.commandId, 'q-1');
  assert.equal(calls[0]?.params.text, 'Updated first prompt');
  assert.equal(host.queuedCommands[0]?.text, 'Updated first prompt');
  assert.equal(host.receipts[0]?.text, 'Updated first prompt');
  assert.equal(activeQueuedEdit(host), undefined);

  // Conflict error keeps inline error visible when item is still queued.
  startQueuedEdit(host, items[1]!);
  updateQueuedEditDraft(host, 'Updated second');
  nextError = new Error('Queued message already started or was removed');
  await saveQueuedEdit(host);
  assert.equal(activeQueuedEdit(host)?.error, 'Queued message already started or was removed');
  assert.equal(activeQueuedEdit(host)?.saving, false);

  // Steer all invokes NATIVE_SESSION_STEER_ALL_QUEUED with FIFO commandIds snapshot.
  await steerAllQueuedFollowUps(host, items);
  assert.equal(calls.at(-1)?.method, Methods.NATIVE_SESSION_STEER_ALL_QUEUED);
  assert.deepEqual(calls.at(-1)?.params.commandIds, ['q-1', 'q-2']);
  assert.equal(isSteeringAllQueued(host), false);
  assert.equal(activeQueuedEdit(host), undefined);

  // Revision bump (session switch) while steering never leaks Steering all state into the new session.
  host.steeringAllRevision = 1;
  assert.equal(isSteeringAllQueued(host), true);
  host.revision = 2;
  assert.equal(isSteeringAllQueued(host), false);
});

test('a steered message waiting on a running tool call renders the waiting note', () => {
  const session = makeSession({ state: 'running' });
  const steered: NativeCommandReceipt = {
    generation: session.generation,
    commandId: 'steer-1',
    state: 'unknown',
    submitted: true,
    accepted: false,
    steered: true,
  };
  const host = (tool?: string) => ({
    receipts: [steered],
    transcript: { events: [], cursor: 0 },
    work: () => (tool ? { since: 0, tool } : undefined),
  });
  const note = litText(renderSteerWaitingNote(host('Bash'), session, true));
  assert.match(note, /data-testid="native-steer-waiting-tool"/);
  assert.match(note, /running Bash call to finish/);
  assert.match(note, /Stop interrupts the turn/);
  assert.doesNotMatch(litText(renderSteerWaitingNote(host('Bash'), session, false)), /Stop/);
  assert.equal(litText(renderSteerWaitingNote(host(), session, true)), '');
});

test('messages on their way show Sending… and only an unconfirmed one offers Retry and Dismiss', () => {
  const session = makeSession();
  const outbox = resolveNativeOutbox({
    session,
    commands: ['lost', 'moving', 'received', 'earlier'].map((commandId) => ({
      commandId,
      generation: commandId === 'earlier' ? 'gen-0' : 'gen-1',
      text: `${commandId} text`,
    })),
    receipts: [
      {
        generation: 'gen-1',
        commandId: 'received',
        state: 'unknown',
        submitted: true,
        accepted: false,
      },
    ],
    events: [],
    sends: {
      state: (commandId) =>
        commandId === 'moving' ? { phase: 'waiting' } : { phase: 'failed', error: 'socket closed' },
    },
  });
  assert.deepEqual(
    outbox.map((item) => [item.commandId, item.state]),
    [
      ['lost', 'unconfirmed'],
      ['moving', 'sending'],
    ],
  );
  const render = (items: typeof outbox) =>
    litText(
      renderQueuedFollowUpsStrip({
        items: [],
        outbox: items,
        disabled: false,
        onCancel: () => {},
        onSteerAll: () => {},
      }),
    );
  const both = render(outbox);
  assert.match(both, /Queued \(2\)/);
  assert.equal(both.match(/native-outbox-retry/g)?.length, 1);
  assert.equal(both.match(/native-outbox-dismiss/g)?.length, 1);
  assert.match(both, /socket closed/);
  assert.doesNotMatch(both, /native-queued-steer-all/, 'the host has nothing to steer yet');
  const moving = render(outbox.slice(1));
  assert.match(moving, /Sending…/);
  assert.doesNotMatch(moving, /native-outbox-retry/);
});
