import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Methods,
  type NativeSessionReadResult,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import type { NativeConversationState } from '@farmslot/protocol/client-cache';

import { installMinimalDom } from '../../components/minimal-dom.fixtures';
import {
  createInteractiveCardReceiptStore,
  createNativeConversationStorage,
  nativeConversationStorageKey,
} from '../../lib/native-conversation-storage';
import { VOICE_MESSAGE_SLOT, type VoiceClip } from '../voice-clips/voice-clip';
import { TEST_RECORDING } from '../voice-clips/voice-clips.fixtures';

import type { VoiceSendOutcome } from './voice-send-outcome';

let connectionStatus: 'connected' | 'disconnected' = 'connected';
let hasClient = true;
const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
let failAttachmentUpload = false;
const createRequests: unknown[] = [];
let uploadGate: Promise<void> | undefined;
/** Holds or fails one message's delivery, by its text. */
const deliveries = new Map<unknown, Promise<void>>();
/** What the host's receipt says about a message, when a test cares. */
let sendReceipt: object = {};
let resumedSession: NativeSessionReadResult['session'] | undefined;

const mockClient = {
  connectionGeneration: 1,
  get connectionState() {
    return connectionStatus;
  },
  subscribe: () => () => undefined,
  request: async (method: string, params: Record<string, unknown> = {}) => {
    if (method === Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD && failAttachmentUpload) {
      throw new Error('Attachment upload rejected by host');
    }
    sentRequests.push({ method, params });
    if (method === Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD) {
      await uploadGate;
      return { ...params, kind: 'document', receivedBytes: params.byteLength, complete: true };
    }
    if (method === Methods.NATIVE_SESSION_SEND) await deliveries.get(params.text);
    return {
      commandId: String(params.commandId ?? 'cmd-1'),
      submitted: true,
      queued: false,
      ...sendReceipt,
    };
  },
};

const session: NativeSessionReadResult['session'] = {
  id: 'copilot-session',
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
    attachments: ['image', 'document', 'audio'],
  },
};

const conversationData: NonNullable<NativeConversationState['data']> = {
  session,
  cursor: 10,
  hasMore: false,
  commands: [],
  pendingRequests: [],
  events: [],
  historyBefore: 0,
  truncated: false,
  retainedBytes: 0,
  historyRead: { pageReadCount: 0, pageAfters: [] },
};

const conversationState: NativeConversationState = {
  status: 'ready',
  conversation: {
    sessionId: 'copilot-session',
    executionNodeId: 'local',
    hostGeneration: 'host-gen-1',
    generation: 'gen-1',
    sequence: 10,
  },
  get observedAt() {
    return Date.now();
  },
  data: conversationData,
};

const storageMap = new Map<string, string>();
const asyncStorageMock = {
  getItem: async (key: string) => storageMap.get(key) ?? null,
  setItem: async (key: string, value: string) => {
    storageMap.set(key, value);
  },
};

const connectionStoreState = () => ({
  workspaceAccess: 'farm' as const,
  status: connectionStatus,
  client: hasClient ? mockClient : null,
  activeProfileId: 'profile-1',
  gatewayUrl: 'ws://127.0.0.1:7917',
  principalId: 'owner-1',
  authorityEpoch: 1,
});

mock.module('@react-native-async-storage/async-storage', {
  defaultExport: asyncStorageMock,
});
mock.module('expo-router', {
  namedExports: {
    useIsFocused: () => true,
  },
});
mock.module('../../hooks/useNativeConversation', {
  namedExports: {
    useNativeConversation: (target?: NativeSessionTargetParams): NativeConversationState =>
      target ? conversationState : { status: 'loading' },
  },
});
mock.module('../../hooks/useResourceQuery', {
  namedExports: {
    useResourceQuery: () => ({ status: 'loading' }),
  },
});
mock.module('../../store/connection', {
  namedExports: {
    useConnectionStore: Object.assign(
      (selector: (s: ReturnType<typeof connectionStoreState>) => unknown) =>
        selector(connectionStoreState()),
      { getState: connectionStoreState },
    ),
  },
});
mock.module('../../store/held-connection', {
  namedExports: {
    useHeldConnection: () => connectionStatus === 'connected',
  },
});
mock.module('../../lib/use-workspace-render-access', {
  namedExports: {
    useWorkspaceRenderAccess: () => 'farm',
  },
});
mock.module('../../lib/resource-cache', {
  namedExports: {
    getResourceCache: () => ({
      conversations: {
        read: () => conversationState,
        retry: () => undefined,
      },
      read: () => ({ status: 'ready' }),
    }),
    getResourceNativeOwnerId: () => 'owner-1',
  },
});
mock.module('../../farmslot/run-collections-proof', {
  namedExports: {
    observeNativeConversation: () => () => undefined,
  },
});
mock.module('../../lib/native-conversation-storage', {
  namedExports: {
    createNativeConversationStorage,
    createInteractiveCardReceiptStore,
    nativeConversationStorageKey,
  },
});
mock.module('./use-native-session-setup', {
  namedExports: {
    useNativeSessionSetup: () => ({
      viewModel: { error: undefined },
      actions: {
        create: async (observableWork: boolean) => {
          createRequests.push(observableWork);
        },
      },
    }),
  },
});
mock.module('./use-native-session-resume', {
  namedExports: {
    useNativeSessionResume: () => ({
      viewModel: { available: false, busy: false, ready: false, error: '', profiles: {} },
      actions: {
        profiles: {},
        resume: async () => resumedSession,
        implement: async () => undefined,
      },
    }),
  },
});

let readyOverride = false;
mock.module('../../lib/native-conversation', {
  namedExports: {
    mergeIncomingConversationDraft: (_current: string, incoming: string) => incoming,
    nativeConversationWritable: ({
      allowed,
      connected,
    }: {
      allowed: boolean;
      connected: boolean;
    }) => allowed && connected && readyOverride,
    planIncomingDraftRequest: () => ({ action: 'ignore' as const }),
    resolveRestoredConversationControls: () => ({
      draft: '',
      pending: [],
      queued: [],
      responses: [],
      appliedSeq: undefined,
      shouldPersist: false,
    }),
  },
});

const STORAGE_KEY = nativeConversationStorageKey({
  profile: 'profile-1',
  gatewayUrl: 'ws://127.0.0.1:7917',
  principalId: 'owner-1',
  node: 'local',
  sessionId: 'copilot-session',
});

async function renderController(isReady: boolean) {
  readyOverride = isReady;
  const { useNativeConversationController } = await import('./use-native-conversation-controller');
  let captured!: ReturnType<typeof useNativeConversationController>;
  function Harness() {
    captured = useNativeConversationController({
      sessionId: 'copilot-session',
      executionNodeId: 'local',
    });
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness));
  return captured;
}

test('Stop & Send preserves overrideText into draft storage when disconnected or non-writable', async () => {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'disconnected';
  hasClient = false;

  const controller = await renderController(false);
  assert.equal(controller.viewModel.writable, false);

  await controller.actions.send(undefined, 'Dictated while offline');
  assert.equal(sentRequests.length, 0);
  const saved = JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as { draft?: string };
  assert.equal(saved.draft, 'Dictated while offline');
});

test('Stop & Send preserves overrideText into draft storage when attachment upload fails before delivery', async () => {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'connected';
  hasClient = true;
  failAttachmentUpload = true;

  const controller = await renderController(true);
  assert.equal(controller.viewModel.writable, true);

  // Stage an attachment whose upload fails so send() throws before gateway delivery.
  controller.actions.addAttachment({
    filename: 'note.txt',
    mimeType: 'text/plain',
    base64: 'aGVsbG8=',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  await controller.actions.send(undefined, 'Dictated with failing attachment');
  assert.equal(sentRequests.filter((req) => req.method === Methods.NATIVE_SESSION_SEND).length, 0);
  const saved = JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as { draft?: string };
  assert.equal(saved.draft, 'Dictated with failing attachment');
});

test('Stop & Send dispatches overrideText once and clears persisted draft on success', async () => {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'connected';
  hasClient = true;
  failAttachmentUpload = false;

  const controller = await renderController(true);
  assert.equal(controller.viewModel.writable, true);

  await controller.actions.send(undefined, 'Ship the voice dictation PR');
  const sendCalls = sentRequests.filter((req) => req.method === Methods.NATIVE_SESSION_SEND);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]!.params.text, 'Ship the voice dictation PR');
  const saved = JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as { draft?: string };
  assert.equal(saved.draft, '');
});

test('New Chat hands its launch options to the session it starts', async () => {
  connectionStatus = 'connected';
  hasClient = true;
  const controller = await renderController(true);
  await controller.actions.creation.create('hi', { observableWork: true, workspace: {} });
  await controller.actions.creation.create('hi', { observableWork: false });
  assert.deepEqual(createRequests, [
    { observableWork: true, workspace: {} },
    { observableWork: false },
  ]);
});

test('a send carries the reply and pasted texts once, also when steering', async () => {
  connectionStatus = 'connected';
  hasClient = true;
  failAttachmentUpload = false;
  for (const delivery of [undefined, 'steer'] as const) {
    storageMap.clear();
    sentRequests.length = 0;
    const { actions } = await renderController(true);
    actions.collapsePaste('a wall of logs', 'this one');
    actions.setReply({
      author: 'assistant',
      label: 'Codex',
      preview: 'Which log?',
      quote: 'Which log?',
    });
    await actions.send(delivery);
    await actions.send(delivery);
    const sent = sentRequests.filter((req) => req.method === Methods.NATIVE_SESSION_SEND);
    assert.deepEqual(
      sent.map((req) => req.params.text),
      ['> Replying to your earlier message:\n> Which log?\n\na wall of logs\n\nthis one'],
    );
    const saved = JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
    assert.deepEqual([saved.draft, saved.pastes], ['', undefined]);
  }
});

test('a paste is kept with the draft until sent, and goes out without typed text', async () => {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'connected';
  hasClient = true;
  const { actions } = await renderController(true);
  actions.collapsePaste('first', '');
  actions.collapsePaste('second', '');
  await actions.saveDraft();
  const saved = JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as {
    pastes: { id: string; text: string }[];
  };
  assert.deepEqual(
    saved.pastes.map((paste) => paste.text),
    ['first', 'second'],
  );
  actions.removePaste(saved.pastes[0]!.id);
  await actions.send();
  assert.equal(sentRequests.at(-1)?.params.text, 'second');
});

test('Paste inline puts the text back after what was typed', async () => {
  storageMap.clear();
  const { actions } = await renderController(true);
  actions.collapsePaste('pasted', 'typed');
  await actions.saveDraft();
  const { pastes } = JSON.parse(storageMap.get(STORAGE_KEY)!) as { pastes: { id: string }[] };
  actions.inlinePaste(pastes[0]!.id);
  await actions.saveDraft();
  const saved = JSON.parse(storageMap.get(STORAGE_KEY)!) as Record<string, unknown>;
  assert.deepEqual([saved.draft, saved.pastes], ['typed\npasted', undefined]);
});

test('Resume carries the pasted texts to the resumed conversation with the draft', async () => {
  storageMap.clear();
  connectionStatus = 'connected';
  hasClient = true;
  const { actions } = await renderController(true);
  actions.collapsePaste('a wall of logs', 'typed');
  resumedSession = { ...session, id: 'resumed' };
  await actions.resume.resume();
  resumedSession = undefined;
  const saved = JSON.parse(storageMap.get(STORAGE_KEY.replace('copilot-session', 'resumed'))!) as {
    draft: string;
    pastes: { text: string }[];
  };
  assert.equal(saved.draft, 'typed');
  assert.deepEqual(
    saved.pastes.map((paste) => paste.text),
    ['a wall of logs'],
  );
});

test('a send whose upload outlasts its conversation leaves the next one alone and is kept', async () => {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'connected';
  hasClient = true;
  failAttachmentUpload = false;
  readyOverride = true;
  const { useNativeConversationController } = await import('./use-native-conversation-controller');
  let controller!: ReturnType<typeof useNativeConversationController>;
  const Host = ({ sessionId }: { sessionId: string }) => {
    controller = useNativeConversationController({ sessionId, executionNodeId: 'local' });
    return null;
  };
  Object.assign(globalThis, { __DEV__: false });
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  const show = (sessionId: string) =>
    act(async () => root.render(React.createElement(Host, { sessionId })));
  let finishUpload!: () => void;
  uploadGate = new Promise((resolve) => (finishUpload = resolve));
  try {
    await show('left-session');
    await act(async () => {
      // As a file shared into the app is staged: it uploads when the message is sent.
      controller.actions.addAttachment(
        { filename: 'note.txt', mimeType: 'text/plain', base64: 'aGVsbG8=' },
        { deferUpload: true },
      );
      controller.actions.collapsePaste('first paste', 'first draft');
    });
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = controller.actions.send();
    });
    assert.equal(controller.viewModel.attachments[0]?.status, 'uploading');
    await show('next-session');
    assert.equal(controller.viewModel.pastes.length, 0, 'the next conversation starts clean');
    await act(async () => controller.actions.collapsePaste('next paste', 'next draft'));
    await act(async () => {
      finishUpload();
      await sending;
    });
    assert.equal(controller.viewModel.draft, 'next draft');
    assert.equal(controller.viewModel.canSend, true, 'the next conversation can send');
    assert.deepEqual(
      controller.viewModel.pastes.map((paste) => paste.text),
      ['next paste'],
    );
    const kept = JSON.parse(
      storageMap.get(STORAGE_KEY.replace('copilot-session', 'left-session')) ?? '{}',
    ) as {
      draft?: string;
      pastes?: { text: string }[];
    };
    assert.equal(kept.draft, 'first draft');
    assert.deepEqual(
      kept.pastes?.map((paste) => paste.text),
      ['first paste'],
    );
    assert.ok(!sentRequests.some((req) => req.method === Methods.NATIVE_SESSION_SEND));
  } finally {
    uploadGate = undefined;
    await act(async () => root.unmount());
    dom.restore();
  }
});

async function withMountedController(
  sessionId: string,
  run: (
    current: () => Awaited<ReturnType<typeof renderController>>,
    send: (text: string) => Promise<void>,
  ) => Promise<void>,
) {
  storageMap.clear();
  sentRequests.length = 0;
  connectionStatus = 'connected';
  hasClient = true;
  readyOverride = true;
  const { useNativeConversationController } = await import('./use-native-conversation-controller');
  let controller!: ReturnType<typeof useNativeConversationController>;
  const Host = () => {
    controller = useNativeConversationController({ sessionId, executionNodeId: 'local' });
    return null;
  };
  Object.assign(globalThis, { __DEV__: false });
  const dom = installMinimalDom();
  const root = createRoot(dom.container);
  try {
    await act(async () => root.render(React.createElement(Host)));
    await run(
      () => controller,
      async (text) => {
        await act(async () => controller.actions.setDraft(text));
        assert.equal(controller.viewModel.canSend, true, `"${text}" can be sent`);
        await act(async () => {
          void controller.actions.send();
        });
        assert.equal(controller.viewModel.draft, '', 'the composer is free at once');
      },
    );
  } finally {
    deliveries.clear();
    sendReceipt = {};
    await act(async () => root.unmount());
    dom.restore();
  }
}
const sentTexts = () =>
  sentRequests
    .filter((req) => req.method === Methods.NATIVE_SESSION_SEND)
    .map((req) => req.params.text);
const savedOutbox = (sessionId: string) => {
  const saved = JSON.parse(
    storageMap.get(STORAGE_KEY.replace('copilot-session', sessionId)) ?? '{}',
  ) as { outbox?: { text: string }[] };
  return (saved.outbox ?? []).map((item) => item.text);
};

test('messages queue while the first is still being delivered, and go out in order', async () => {
  await withMountedController('fifo', async (current, send) => {
    let answerFirst!: () => void;
    deliveries.set('one', new Promise((resolve) => (answerFirst = resolve)));
    for (const text of ['one', 'two', 'three']) await send(text);
    assert.deepEqual(sentTexts(), ['one'], 'the next waits for the first answer');
    assert.deepEqual(
      current().viewModel.outbox.map((item) => [item.text, item.deliveryLabel]),
      [
        ['one', 'Sending…'],
        ['two', 'Sending…'],
        ['three', 'Sending…'],
      ],
    );
    assert.deepEqual(savedOutbox('fifo'), ['one', 'two', 'three']);
    await act(async () => answerFirst());
    assert.deepEqual(sentTexts(), ['one', 'two', 'three']);
  });
});

test('a message the host answered but does not show yet leaves the composer free', async () => {
  await withMountedController('unaccepted', async (current, send) => {
    await send('one');
    assert.deepEqual(sentTexts(), ['one']);
    assert.equal(current().viewModel.outbox.length, 1, 'answered, no receipt yet');
    await send('two');
    assert.deepEqual(sentTexts(), ['one', 'two']);
  });
});

test('an unconfirmed delivery offers Retry and Dismiss on that message alone', async () => {
  await withMountedController('unconfirmed', async (current, send) => {
    const states = () =>
      current().viewModel.outbox.map((item) => [item.text, item.state, item.error]);
    let failFirst!: (cause: Error) => void;
    deliveries.set('one', new Promise((_, reject) => (failFirst = reject)));
    await send('one');
    await send('two');
    await act(async () => failFirst(new Error('Request timed out')));
    assert.deepEqual(sentTexts(), ['one', 'two'], 'the follow-up still goes out');
    assert.deepEqual(states(), [
      ['one', 'unconfirmed', 'Request timed out'],
      ['two', 'sending', undefined],
    ]);
    assert.equal(current().viewModel.error, '');
    await send('three');

    const id = current().viewModel.outbox[0]!.commandId;
    deliveries.set('one', Promise.reject(new Error('Still unreachable')));
    await act(async () => current().actions.retry(id));
    const attempts = sentRequests.filter((req) => req.params.text === 'one');
    assert.deepEqual(
      attempts.map((req) => req.params.commandId),
      [id, id],
      'a retry repeats the same command',
    );
    assert.deepEqual(states()[0], ['one', 'unconfirmed', 'Still unreachable']);

    await act(async () => current().actions.dismiss(id));
    assert.deepEqual(
      states().map(([text]) => text),
      ['two', 'three'],
    );
    assert.deepEqual(savedOutbox('unconfirmed'), ['two', 'three']);
  });
});

test('messages still waiting when the connection changes return to the composer in order', async () => {
  await withMountedController('reconnected', async (current, send) => {
    let answerFirst!: () => void;
    deliveries.set('one', new Promise((resolve) => (answerFirst = resolve)));
    for (const text of ['one', 'two', 'three']) await send(text);
    await act(async () => current().actions.setDraft('typed since'));
    try {
      mockClient.connectionGeneration = 2;
      await act(async () => answerFirst());
    } finally {
      mockClient.connectionGeneration = 1;
    }
    assert.deepEqual(sentTexts(), ['one']);
    assert.equal(current().viewModel.draft, 'two\n\nthree\n\ntyped since');
    assert.deepEqual(savedOutbox('reconnected'), ['one']);
  });
});

test('a message waiting for its turn does not reach a session that restarted meanwhile', async () => {
  await withMountedController('restarted', async (current, send) => {
    let answerFirst!: () => void;
    deliveries.set('one', new Promise((resolve) => (answerFirst = resolve)));
    await send('one');
    await send('two');
    try {
      conversationData.session = { ...session, generation: 'gen-2' };
      await act(async () => answerFirst());
    } finally {
      conversationData.session = session;
    }
    assert.deepEqual(sentTexts(), ['one']);
    assert.equal(current().viewModel.draft, 'two');
  });
});

test('an unconfirmed card reply holds its card until it is dismissed', async () => {
  await withMountedController('card', async (current) => {
    const card = 'local:copilot-session:card-1';
    deliveries.set('Option A', Promise.reject(new Error('Request timed out')));
    await act(async () => {
      await current().actions.submitCard(card, 'Option A', 'A');
    });
    const { commandId } = current().viewModel.outbox[0]!;
    assert.deepEqual(current().viewModel.cardReceipts[card], {
      phase: 'queued',
      commandId,
      summary: 'A',
    });
    await act(async () => current().actions.dismiss(commandId));
    assert.equal(current().viewModel.cardReceipts[card], undefined);
  });
});

const spokenClip = (sessionId: string, change: Partial<VoiceClip> = {}): VoiceClip => ({
  ...TEST_RECORDING,
  scope: `local:${sessionId}`,
  gatewayKey: 'profile-1',
  principalId: 'owner-1',
  id: 'clip',
  createdAt: 1,
  commandId: 'mobile-voice-clip',
  field: null,
  held: null,
  stage: 'sending',
  transcript: 'and run the tests',
  error: null,
  modelMissing: false,
  downloadProgress: null,
  unsaved: false,
  outboxKeys: [],
  textAdded: false,
  ...change,
});

const ACCEPTED = { state: 'accepted', accepted: true };

test('a voice message takes what the composer held, and leaves what is typed next alone', async () => {
  await withMountedController('copilot-session', async (current) => {
    await act(async () => {
      // An earlier test here left a paste in this conversation's saved draft.
      for (const { id } of current().viewModel.pastes) current().actions.removePaste(id);
      current().actions.collapsePaste('a wall of logs', 'Review PR 42');
    });
    let held!: ReturnType<ReturnType<typeof current>['actions']['holdForVoice']>;
    await act(async () => {
      held = current().actions.holdForVoice();
    });
    assert.equal(held.draft, 'Review PR 42');
    assert.deepEqual([current().viewModel.draft, current().viewModel.pastes], ['', []]);
    await act(async () => current().actions.setDraft('the next message'));

    let outcome: unknown;
    sendReceipt = ACCEPTED;
    await act(async () => {
      const wrapper = `Screen: run A\n\n${VOICE_MESSAGE_SLOT}`;
      outcome = await current().actions.sendVoice(
        spokenClip('copilot-session', { held: { ...held, wrapper } }),
      );
    });
    assert.deepEqual(outcome, { status: 'sent' });
    assert.deepEqual(sentTexts(), [
      'Screen: run A\n\na wall of logs\n\nReview PR 42 and run the tests',
    ]);
    assert.equal(current().viewModel.draft, 'the next message');

    await act(async () => current().actions.restoreFromVoice(held));
    assert.equal(current().viewModel.draft, 'Review PR 42\n\nthe next message');
    assert.equal(current().viewModel.pastes.length, 1);
  });
});

test('an unconfirmed voice message is retried with the same command and leaves no outbox row', async () => {
  await withMountedController('copilot-session', async (current) => {
    const send = async () => {
      let outcome!: VoiceSendOutcome;
      await act(async () => {
        outcome = await current().actions.sendVoice(spokenClip('copilot-session'));
      });
      return outcome;
    };
    deliveries.set('and run the tests', Promise.reject(new Error('Connection closed')));
    assert.deepEqual(await send(), {
      status: 'failed',
      error: 'Not confirmed as sent: Connection closed',
      rejected: false,
    });
    assert.deepEqual(current().viewModel.outbox, []);
    assert.deepEqual(savedOutbox('copilot-session'), []);
    deliveries.clear();
    sendReceipt = ACCEPTED;
    assert.deepEqual(await send(), { status: 'sent' });
    assert.deepEqual(
      sentRequests
        .filter((req) => req.method === Methods.NATIVE_SESSION_SEND)
        .map((req) => req.params.commandId),
      ['mobile-voice-clip', 'mobile-voice-clip'],
    );
  });
});

test('an answer without acceptance is no delivery, and a settled failure is told apart', async () => {
  await withMountedController('copilot-session', async (current) => {
    const send = async (receipt: object) => {
      sendReceipt = receipt;
      let outcome!: VoiceSendOutcome;
      await act(async () => {
        outcome = await current().actions.sendVoice(
          spokenClip('copilot-session', { commandId: `voice-${JSON.stringify(receipt)}` }),
        );
      });
      return outcome.status === 'failed' ? `failed:${outcome.rejected}` : outcome.status;
    };
    assert.equal(await send({ state: 'pending', accepted: false }), 'unconfirmed');
    assert.equal(await send({ state: 'unknown', accepted: false }), 'unconfirmed');
    assert.equal(
      await send({ state: 'pending', submitted: false, queued: true }),
      'unconfirmed',
      'the host can still drop a queued message',
    );
    assert.equal(
      await send({ state: 'failed', accepted: true }),
      'sent',
      'its turn failed, but the agent had it',
    );
    assert.equal(await send({ state: 'failed', submitted: false, accepted: false }), 'failed:true');
  });
});

test('text a failed save left in the draft is not added twice', async () => {
  await withMountedController('copilot-session', async (current) => {
    const clip = spokenClip('copilot-session', { transcript: 'run the tests' });
    await act(async () => {
      current().actions.setDraft('typed');
      current().actions.addVoiceText(clip);
    });
    assert.equal(current().viewModel.draft, 'typed run the tests');
    await act(async () => current().actions.addVoiceText({ ...clip, textAdded: true }));
    assert.equal(current().viewModel.draft, 'typed run the tests');
    await act(async () => {
      current().actions.setDraft('typed');
      current().actions.addVoiceText({ ...clip, textAdded: true });
    });
    assert.equal(current().viewModel.draft, 'typed run the tests', 'gone from the draft: added');
  });
});

test('the saved draft is cleared only once the clip is saved, and only if it has not changed', async () => {
  await withMountedController('copilot-session', async (current) => {
    const savedDraft = () =>
      (JSON.parse(storageMap.get(STORAGE_KEY) ?? '{}') as { draft?: string }).draft;
    await act(async () => {
      current().actions.setDraft('typed first');
      await current().actions.saveDraft();
    });
    let held!: ReturnType<ReturnType<typeof current>['actions']['holdForVoice']>;
    await act(async () => {
      held = current().actions.holdForVoice();
    });
    assert.deepEqual([current().viewModel.draft, savedDraft()], ['', 'typed first']);
    await current().actions.clearHeldDraft(held);
    assert.equal(savedDraft(), '');
    await act(async () => {
      current().actions.setDraft('typed next');
      await current().actions.saveDraft();
    });
    await current().actions.clearHeldDraft(held);
    assert.equal(savedDraft(), 'typed next');
  });
});

test('Discard also takes the message out of the outbox of another route to the session', async () => {
  await withMountedController('copilot-session', async (current) => {
    const otherRoute = 'other-route-outbox';
    const clip = spokenClip('copilot-session', { outboxKeys: [otherRoute] });
    const other = { commandId: 'typed-message', text: 'stays' };
    storageMap.set(
      otherRoute,
      JSON.stringify({
        draft: 'its draft',
        outbox: [{ commandId: clip.commandId, text: 'goes' }, other],
      }),
    );
    await act(async () => current().actions.dropVoiceCommand(clip));
    assert.deepEqual(JSON.parse(storageMap.get(otherRoute)!), {
      draft: 'its draft',
      outbox: [other],
    });
  });
});

test('a voice message never goes to another conversation, nor out on a dropped connection', async () => {
  await withMountedController('copilot-session', async (current) => {
    const status = async (clip: VoiceClip) => (await current().actions.sendVoice(clip)).status;
    assert.equal(await status(spokenClip('another-session')), 'not-now');
    connectionStatus = 'disconnected';
    assert.equal(await status(spokenClip('copilot-session')), 'not-now');
    assert.deepEqual(sentTexts(), []);
  });
});
