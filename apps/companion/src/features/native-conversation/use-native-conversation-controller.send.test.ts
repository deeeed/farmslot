import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Methods,
  type NativeSessionReadResult,
  type NativeSessionTargetParams,
} from '@farmslot/protocol';
import type { NativeConversationState } from '@farmslot/protocol/client-cache';

import {
  createInteractiveCardReceiptStore,
  createNativeConversationStorage,
  nativeConversationStorageKey,
} from '../../lib/native-conversation-storage';

let connectionStatus: 'connected' | 'disconnected' = 'connected';
let hasClient = true;
const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
let failAttachmentUpload = false;
const createRequests: unknown[] = [];
let resumedSession: NativeSessionReadResult['session'] | undefined;

const mockClient = {
  connectionGeneration: 1,
  get connectionState() {
    return connectionStatus;
  },
  request: async (method: string, params: Record<string, unknown> = {}) => {
    if (method === Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD && failAttachmentUpload) {
      throw new Error('Attachment upload rejected by host');
    }
    sentRequests.push({ method, params });
    return { commandId: String(params.commandId ?? 'cmd-1'), submitted: true, queued: false };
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
    nativeRetryAvailable: () => false,
    planIncomingDraftRequest: () => ({ action: 'ignore' as const }),
    resolveRestoredConversationControls: () => ({
      draft: '',
      pending: undefined,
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

test('New Chat hands its Observable Work choice to the session it starts', async () => {
  connectionStatus = 'connected';
  hasClient = true;
  const controller = await renderController(true);
  await controller.actions.creation.create('hi', true);
  await controller.actions.creation.create('hi', false);
  assert.deepEqual(createRequests, [true, false]);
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
