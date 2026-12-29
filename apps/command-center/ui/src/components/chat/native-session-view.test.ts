import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import {
  Methods,
  type NativeApprovalMode,
  type NativeCommandReceipt,
  type NativeSessionCatalogResult,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
} from '@farmslot/protocol';
import {
  buildNativeHistoryWindowSummary,
  createGatewayResourceCache,
  createMemoryResourceStore,
  type GatewayResourceCache,
  type NativeConversationCache,
  type NativeConversationState,
  nativeObservationQuery,
  type NativeTimelineRow,
} from '@farmslot/protocol/client-cache';
import {
  boundNativeQueuedReceiptText,
  formatNativeQueuedTruncatedNotice,
  resolveNativeQueuedFollowUps,
} from '@farmslot/protocol/native-session-models/queued-followups';
import { catalogForNativeRunners, ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { ResourceCacheConformanceTransport } from '../../../../../../packages/protocol/src/client-cache/conformance.js';
import { GatewayRequestTimeoutError } from '../../gateway-request-timeout.js';
import { litBinding, litBindings, litButtonClick, litText } from '../../testing/lit-text.js';
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';

import {
  type NativeReadStatusRowContext,
  renderNativeReadStatus,
} from './native-read-status-view.js';
import type { NativeSessionFixture } from './native-session-view.js';
import type { NativeSessionApi } from './native-workspace.js';

// The view keeps its command and draft in localStorage, which node lacks.
const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});

// The workspace pane pulls CSS and Monaco that node can't load; the gateway client opens sockets.
mock.module('./native-workspace.js', { namedExports: {} });
let gatewayRequestMock: ((method: string, params?: unknown) => Promise<unknown>) | undefined;
mock.module('../../gateway-client.js', {
  namedExports: {
    gateway: {
      request: (method: string, params?: unknown) => {
        if (!gatewayRequestMock) {
          return Promise.reject(new Error(`Unexpected gateway.request(${method})`));
        }
        return gatewayRequestMock(method, params);
      },
    },
  },
});
mock.module('../../state.js', {
  namedExports: {
    getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet: null }),
    subscribe: () => () => undefined,
  },
});
let offlineCache: GatewayResourceCache | undefined;
mock.module('../../resource-cache.js', {
  namedExports: {
    getResourceCache: () => offlineCache,
    getResourceWorkspaceAccess: () => 'farm',
    getResourceNativeOwnerId: () => (offlineCache ? 'offline-native-owner' : undefined),
    getResourceWorkspaceKey: () => (offlineCache ? 'offline-native-owner-scope' : undefined),
    subscribeResourceCache: () => () => undefined,
  },
});

const { NativeSessionView } = await import('./native-session-view.js');
const { ChatMessageElement } = await import('./chat-message.js');
const { renderTimelineEntry } =
  await import('./native-session-view/native-session-view-entry-renderers.js');

test('native route renders stored catalog while disconnected and keeps creation unavailable', async () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#fleet' } });
  const scope = {
    gatewayUrl: 'ws://offline-native.invalid',
    principalId: 'offline-native-owner',
    principalGeneration: 0,
  };
  const authority = { roles: [], workspaceAccess: 'farm' as const };
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority });
  const catalog: NativeSessionCatalogResult = {
    runners: [
      {
        runner: 'codex',
        models: ['stored-model'],
        defaultModel: 'stored-model',
        modes: ['default'],
      },
    ],
    contexts: [{ cwd: '/workspace/offline-fixture', label: 'Stored working directory' }],
  };
  for (const [method, data] of [
    [Methods.NATIVE_SESSION_CATALOG, catalog],
    [Methods.NATIVE_SESSION_LIST, { sessions: [] }],
  ] as const) {
    const query = nativeObservationQuery(method, {}, scope.principalId);
    await store.putQuery({
      id: query.id,
      data,
      bytes: JSON.stringify(data).length,
      observedAt: 123,
    });
  }
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.authority = authority;
  offlineCache = createGatewayResourceCache({ transport, store });
  const view = new NativeSessionView();
  try {
    await Reflect.get(view, 'refreshSessions').call(view);
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(Reflect.get(view, 'catalog'), catalog);
    assert.equal(Reflect.get(view, 'catalogCurrent'), false);
    const rendered = litText(Reflect.get(view, 'render').call(view));
    assert.match(rendered, /Stored working directory/);
    assert.doesNotMatch(rendered, /Connect to the gateway to choose a runner/);
    assert.equal(transport.requestCount, 0);
  } finally {
    for (const stop of Reflect.get(view, 'inventoryStops')) stop();
    await offlineCache.dispose();
    offlineCache = undefined;
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('cold native collection refusals retain their code through the real cache and header', async () => {
  const scope = {
    gatewayUrl: 'ws://native-denial.invalid',
    principalId: 'offline-native-owner',
    principalGeneration: 1,
  };
  const authority = { roles: [], workspaceAccess: 'farm' as const };
  const store = createMemoryResourceStore();
  await store.setMetadata({ scope, authority });
  const transport = new ResourceCacheConformanceTransport(scope);
  transport.connection.connected = true;
  transport.connection.authority = authority;
  const capabilities = transport.connection.capabilities;
  assert(capabilities?.resourceChanges);
  transport.connection.capabilities = {
    ...capabilities,
    resourceChanges: { ...capabilities.resourceChanges, observedReads: 1 },
  };
  offlineCache = createGatewayResourceCache({ transport, store });
  const view = new NativeSessionView();
  Reflect.set(view, 'connected', true);
  try {
    await Reflect.get(view, 'refreshSessions').call(view);
    for (let i = 0; i < 2; i++) (await transport.nextRead()).reject('AUTH_FORBIDDEN');
    for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(Reflect.get(view, 'catalogCurrent'), false);
    const status = litBinding(Reflect.get(view, 'render').call(view), '.context=');
    assert(status && typeof status === 'object');
    assert.equal(Reflect.get(status, 'readErrorCode'), 'AUTH_FORBIDDEN');
    assert.equal(Reflect.get(status, 'connected'), true);
    assert.equal(transport.requestCount, 2);
  } finally {
    for (const stop of Reflect.get(view, 'inventoryStops')) stop();
    await offlineCache.dispose();
    offlineCache = undefined;
  }
});

for (const [executionNodeId, homeDirectory] of [
  ['macwork', '/Users/native-person'],
  ['mini', '/Volumes/Data/operator'],
] as const) {
  test(`custom directory stays on ${executionNodeId} and defaults to its reported home`, async () => {
    const catalog: NativeSessionCatalogResult = {
      runners: [
        {
          runner: 'codex',
          models: ['gpt-6.1-sol'],
          defaultModel: 'gpt-6.1-sol',
          modes: ['default'],
        },
      ],
      executionNodes: [{ executionNodeId, label: executionNodeId, homeDirectory }],
      contexts: [{ executionNodeId, cwd: `${homeDirectory}/project`, label: 'Project' }],
    };
    let requested: unknown;
    const view = new NativeSessionView();
    Object.assign(view, {
      connected: true,
      creating: true,
      catalog,
      executionNodeId,
      cwd: `${homeDirectory}/project`,
      profileReady: true,
      mode: 'default',
      prompt: 'Read the workspace',
      fixture: {
        catalog: async () => catalog,
        list: async () => ({ sessions: [] }),
        read: async () => page(receipt(false)),
      },
      executionPicker: new ReviewDispatchViewModel({
        context: { allowedActions: ['chat'] },
        catalog: catalogForNativeRunners(catalog.runners, undefined, executionNodeId),
        sequence: [{ runner: 'codex', model: 'gpt-6.1-sol', effort: null, mode: 'cold' }],
      }),
      api: {
        request: async (method: string, params: unknown) => {
          assert.equal(method, Methods.NATIVE_SESSION_CREATE);
          requested = params;
          throw new Error('Captured without starting');
        },
      },
    });
    // The header has no session selector, so the working-directory selector is first.
    const change = litBindings(Reflect.get(view, 'render').call(view), '@change=')[0];
    assert(typeof change === 'function');
    const event = new Event('change');
    Object.defineProperty(event, 'target', { value: { value: `custom:${executionNodeId}` } });
    Reflect.apply(change, view, [event]);
    assert.equal(Reflect.get(view, 'executionNodeId'), executionNodeId);
    assert.equal(Reflect.get(view, 'cwd'), homeDirectory);
    await Reflect.get(view, 'create').call(view);
    assert.deepEqual(requested, {
      executionNodeId,
      cwd: homeDirectory,
      runner: 'codex',
      model: 'gpt-6.1-sol',
      effort: undefined,
      mode: 'default',
      approvalMode: 'bypass',
    });
  });
}

test('custom directory does not redirect an unavailable selected machine or create there', async () => {
  let requests = 0;
  const catalog: NativeSessionCatalogResult = {
    runners: [],
    contexts: [],
    executionNodes: [
      { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/farm' },
      {
        executionNodeId: 'macwork',
        label: 'macwork',
        homeDirectory: '/Users/person',
        unavailableReason: 'Refresh native host',
      },
    ],
  };
  const view = new NativeSessionView();
  Object.assign(view, {
    connected: true,
    creating: true,
    fixture: {
      catalog: async () => catalog,
      list: async () => ({ sessions: [] }),
      read: async () => page(receipt(false)),
    },
    catalog,
    executionNodeId: 'macwork',
    cwd: '',
    profileReady: true,
    api: {
      request: async () => {
        requests++;
      },
    },
  });
  assert.match(litText(Reflect.get(view, 'render').call(view)), /macwork.*Unavailable/s);
  const change = litBinding(Reflect.get(view, 'render').call(view), '@change=');
  assert(typeof change === 'function');
  const event = new Event('change');
  Object.defineProperty(event, 'target', { value: { value: 'custom:macwork' } });
  Reflect.apply(change, view, [event]);
  assert.equal(Reflect.get(view, 'executionNodeId'), 'macwork');
  await Reflect.get(view, 'create').call(view);
  assert.equal(Reflect.get(view, 'cwd'), '', 'disabled target is not selected');
  assert.equal(requests, 0);
});

test('the address has the model of the node switched to, not the one it replaced', async (t) => {
  const { chooseLaunchNode } =
    await import('./native-session-view/native-session-view-launch-memory.js');
  const original = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = { hash: '#native?executionNodeId=macpro&model=xai%2Fgrok-4.7' };
  const write = (_data: unknown, _title: string, url: string) => {
    location.hash = url;
  };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: { pushState: write, replaceState: write },
  });
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const catalog: NativeSessionCatalogResult = {
    runners: [
      {
        runner: 'pi',
        models: ['xai/grok-4.7'],
        nodeModels: { macpro: ['xai/grok-4.7'], mini: ['litellm/glm-5p3'] },
        defaultModel: 'xai/grok-4.7',
        modes: ['default'],
      },
    ],
    contexts: [],
    executionNodes: ['macpro', 'mini'].map((id) => ({
      executionNodeId: id,
      label: id,
      homeDirectory: '/fixture',
    })),
  };
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    catalog: catalogForNativeRunners(catalog.runners, undefined, 'macpro'),
    sequence: [{ runner: 'pi', model: 'xai/grok-4.7', effort: null, mode: 'cold' }],
  });
  const view = new NativeSessionView();
  Object.assign(view, { catalog, executionPicker: picker, executionNodeId: 'macpro' });
  chooseLaunchNode(view, 'mini');
  Reflect.get(view, 'updated').call(view, new Map([['executionNodeId', 'macpro']]));
  const params = new URLSearchParams(location.hash.split('?')[1]);
  assert.equal(params.get('executionNodeId'), 'mini');
  assert.equal(picker.selection?.model, 'litellm/glm-5p3');
  assert.equal(params.get('model'), 'litellm/glm-5p3');
});

test('native Default sends the selected node model after switching execution nodes', async () => {
  const catalog: NativeSessionCatalogResult = {
    runners: [
      {
        runner: 'pi',
        models: ['xai/grok-4.7'],
        nodeModels: { macpro: ['xai/grok-4.7'], mini: ['litellm/glm-5p3'] },
        defaultModel: 'xai/grok-4.7',
        modes: ['default'],
      },
    ],
    contexts: [],
  };
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    catalog: catalogForNativeRunners(catalog.runners, undefined, 'macpro'),
    sequence: [{ runner: 'pi', model: 'xai/grok-4.7', effort: null, mode: 'cold' }],
  });
  let requested: unknown;
  const api: NativeSessionApi = {
    request: async (method, params) => {
      assert.equal(method, Methods.NATIVE_SESSION_CREATE);
      requested = params;
      throw new Error('Request captured without starting a session');
    },
  };
  const fixture: NativeSessionFixture = {
    catalog: async () => catalog,
    list: async () => ({ sessions: [] }),
    read: async () => page(receipt(false)),
  };
  const view = Object.create(NativeSessionView.prototype) as {
    updated(changed: Map<string, unknown>): void;
    create(): Promise<void>;
  };
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    requestUpdate: () => undefined,
    dispatchEvent: () => true,
    executionPicker: picker,
    historyObservation: {},
    executionNodeId: 'mini',
    connected: true,
    fixture,
    api,
    profileReady: true,
    revision: 0,
    cwd: '/fixture',
    catalog: {
      ...catalog,
      executionNodes: [{ executionNodeId: 'mini', label: 'mini', homeDirectory: '/fixture' }],
    },
    customCwd: true,
    prompt: 'Read the workspace',
    unavailableNodes: [],
    mode: 'default',
    approvalMode: 'ask',
  });
  view.updated(new Map([['executionNodeId', 'macpro']]));
  assert.equal(picker.selection?.model, 'litellm/glm-5p3');
  // The Default button stores null, exactly as the shared picker does on a click.
  picker.setModel(picker.rows[0].id, null);
  await view.create();
  assert.deepEqual(requested, {
    executionNodeId: 'mini',
    runner: 'pi',
    model: 'litellm/glm-5p3',
    effort: undefined,
    mode: 'default',
    cwd: '/fixture',
    approvalMode: 'ask',
  });
});

/** The private state and methods the tests drive. */
interface View {
  draft: string;
  pendingCommands: Array<{ commandId: string; text: string }>;
  queuedCommands: Array<{ commandId: string; text: string; editedText?: string }>;
  poll(): Promise<void>;
  sessionKey(suffix: string): string;
}

const text = 'Then reply with only the word NEXT.';

function page(receipt: NativeCommandReceipt, generation = 'generation'): NativeSessionReadResult {
  return {
    session: {
      id: 'session',
      generation,
      hostPid: 0,
      runner: 'fixture',
      nativeSessionId: 'conversation',
      ownerPrincipalId: 'owner',
      executionNodeId: 'local',
      accountContextId: 'owner',
      cwd: '/fixture',
      executable: '',
      version: 'fixture',
      mode: 'default',
      accountMode: 'native',
      state: 'closed',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
    },
    events: [],
    cursor: 0,
    hasMore: false,
    commands: [receipt],
    pendingRequests: [],
  };
}

// Built from the prototype so no DOM or render cycle is needed; one fixture read, no rescheduling.
function makeView(receipt: NativeCommandReceipt, draft: string, generation?: string): View {
  const view = Object.create(NativeSessionView.prototype) as View;
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.defineProperty(view, 'updateComplete', { value: Promise.resolve(true) });
  Object.assign(view, {
    requestUpdate: () => undefined,
    schedule: () => undefined,
    followTimeline: () => undefined,
    fixture: { read: async () => page(receipt, generation) },
    storageScope: 'fixture',
    selectedId: 'session',
    selectedNodeId: 'local',
    connected: true,
    polling: false,
    revision: 0,
    transcript: { events: [], cursor: 0 },
    responseAttempts: new Set<string>(),
    draft,
    queuedCommands: [],
    pendingCommands: [
      {
        sessionId: 'session',
        executionNodeId: 'local',
        generation: 'generation',
        commandId: 'queued',
        text,
      },
    ],
  });
  stored.clear();
  stored.set(view.sessionKey('outbox:session'), JSON.stringify(view.pendingCommands));
  return view;
}

const receipt = (submitted: boolean): NativeCommandReceipt => ({
  commandId: 'queued',
  generation: 'generation',
  state: 'failed',
  outcome: 'interrupted',
  submitted,
  accepted: submitted,
});

test('a queued message the session closed before taking goes back to the composer', async () => {
  const view = makeView(receipt(false), 'typed meanwhile');
  await view.poll();
  assert.deepEqual(view.pendingCommands, []);
  assert.equal(view.draft, `${text}\n\ntyped meanwhile`);
  assert.equal(stored.get(view.sessionKey('draft:session')), view.draft);
  assert.equal(stored.has(view.sessionKey('outbox:session')), false);
});

test('a delivered message that failed stays out of the composer', async () => {
  const view = makeView(receipt(true), '');
  await view.poll();
  assert.deepEqual(view.pendingCommands, []);
  assert.equal(view.draft, '');
  assert.equal(stored.has(view.sessionKey('draft:session')), false);
});

test('a queued message a resume carried into the new generation stays out of the composer', async () => {
  // The host may still deliver it: its receipt moved to the new generation, still queued.
  const carried = {
    ...receipt(false),
    generation: 'resumed',
    state: 'pending' as const,
    queued: true,
  };
  const view = makeView(carried, '', 'resumed');
  await view.poll();
  assert.deepEqual(view.pendingCommands, []);
  assert.equal(view.draft, '');
});

test('a host-queued message frees the composer, and a dropped one goes back to it', async () => {
  const waiting: NativeCommandReceipt = {
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
  };
  const view = makeView(waiting, '');
  await view.poll();
  // The strip shows it from here on; no pending bubble or input lock holds it.
  assert.deepEqual(view.pendingCommands, []);
  assert.deepEqual(
    view.queuedCommands.map((command) => command.commandId),
    ['queued'],
  );
  assert.equal(stored.has(view.sessionKey('outbox:session')), false);
  assert.ok(stored.get(view.sessionKey('queued:session'))?.includes('"queued"'));

  Object.assign(view, {
    draft: 'next one',
    fixture: { read: async () => page(receipt(false)) },
  });
  await view.poll();
  assert.deepEqual(view.queuedCommands, []);
  assert.equal(view.draft, `${text}\n\nnext one`);
  assert.equal(stored.has(view.sessionKey('queued:session')), false);
});

test('a queued message edited from another client goes back to the composer with that edit', async () => {
  const waiting = (text: string): NativeCommandReceipt => ({
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    text,
  });
  const view = makeView(waiting(text), '');
  await view.poll();
  // Companion edits it in place; the host's receipt carries the new text while it waits.
  Object.assign(view, { fixture: { read: async () => page(waiting('Edited in Companion.')) } });
  await view.poll();
  assert.equal(view.queuedCommands[0]?.editedText, 'Edited in Companion.');
  // Cancelled: the settled receipt has no text, so only the refreshed copy can restore it.
  Object.assign(view, { fixture: { read: async () => page(receipt(false)) } });
  await view.poll();
  assert.equal(view.draft, 'Edited in Companion.');
});

test('a long edit from another client goes back as the host preview, marked incomplete', async () => {
  const edited = `Edited in Companion. ${'x'.repeat(4_730)}`;
  assert.equal(Buffer.byteLength(edited), 4_751);
  const preview = boundNativeQueuedReceiptText(edited);
  assert.equal(preview.textTruncated, true);
  const waiting = (text: { text: string; textTruncated?: true }): NativeCommandReceipt => ({
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    ...text,
  });
  const view = makeView(waiting({ text }), '');
  await view.poll();
  const longEdit = page(waiting(preview));
  Object.assign(view, { fixture: { read: async () => longEdit } });
  await view.poll();
  // The strip keeps the host's preview: cut short, so it cannot be edited and saved back.
  const editable = {
    ...longEdit.session,
    state: 'running' as const,
    capabilities: { ...longEdit.session.capabilities, editQueued: true, cancelQueued: true },
  };
  const [item] = resolveNativeQueuedFollowUps({
    session: editable,
    localCommand: view.queuedCommands.map((command) => ({ ...command, generation: 'generation' })),
    receipts: longEdit.commands,
    events: [],
  });
  assert.equal(item?.textTruncated, true);
  assert.equal(item?.inlineEditable, false);
  const { saveQueuedEdit, startQueuedEdit } =
    await import('./native-session-view/native-session-view-queued-effects.js');
  const host = view as View & InstanceType<typeof NativeSessionView>;
  const requests: string[] = [];
  Object.assign(view, {
    session: editable,
    connected: true,
    caughtUp: true,
    api: { request: async (method: string) => requests.push(method) },
  });
  startQueuedEdit(host, item!);
  assert.equal(host.queuedEdit, undefined);
  await saveQueuedEdit(host);
  assert.deepEqual(requests, []);
  Object.assign(view, { fixture: { read: async () => page(receipt(false)) } });
  await view.poll();
  // Never the stale pre-edit text: the host's 4 KiB preview, labelled as cut short.
  assert.equal(view.draft, `${preview.text}\n\n[${formatNativeQueuedTruncatedNotice()}]`);
});

test("a local edit clears another client's edit, and saved records keep string edits only", async () => {
  const waiting = (text: string): NativeCommandReceipt => ({
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
    text,
  });
  const view = makeView(waiting(text), '');
  await view.poll();
  Object.assign(view, { fixture: { read: async () => page(waiting('Edited in Companion.')) } });
  await view.poll();
  const { updateQueuedCommandText } =
    await import('./native-session-view/native-session-view-sent-commands.js');
  const { storedLocalCommand } = await import('./native-session-view/native-session-view-model.js');
  updateQueuedCommandText(
    view as View & InstanceType<typeof NativeSessionView>,
    'queued',
    'Edited here.',
  );
  assert.equal(view.queuedCommands[0]?.editedText, undefined);
  Object.assign(view, { fixture: { read: async () => page(receipt(false)) } });
  await view.poll();
  assert.equal(view.draft, 'Edited here.');

  const saved = {
    sessionId: 'session',
    executionNodeId: 'local',
    generation: 'generation',
    commandId: 'queued',
    text,
  };
  assert.ok(storedLocalCommand({ ...saved, editedText: 'kept' }, 'session', 'local'));
  assert.equal(storedLocalCommand({ ...saved, editedText: 42 }, 'session', 'local'), undefined);
});

test("two tabs of one session keep each other's saved queued messages", async () => {
  const waiting: NativeCommandReceipt = {
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
  };
  const view = makeView(waiting, '');
  const otherTab = {
    sessionId: 'session',
    executionNodeId: 'local',
    generation: 'generation',
    commandId: 'other-tab',
    text: 'Queued from the other tab.',
  };
  stored.set(view.sessionKey('queued:session'), JSON.stringify([otherTab]));
  await view.poll();
  const saved = () =>
    (
      JSON.parse(stored.get(view.sessionKey('queued:session')) ?? '[]') as { commandId: string }[]
    ).map((item) => item.commandId);
  assert.deepEqual(saved(), ['other-tab', 'queued']);
  Object.assign(view, { fixture: { read: async () => page(receipt(false)) } });
  await view.poll();
  assert.deepEqual(saved(), ['other-tab']);
});

test('terminal text added before a worker conversation opens lands in that conversation', async () => {
  const { queueNativeChatContext } = await import('./native-chat-context.js');
  const { nativeWorkerAttemptKey } = await import('./native-worker-target.js');
  const worker = {
    runId: 'run',
    contextId: 'context',
    label: 'rev-claude native',
    readOnly: false,
    binding: {
      sessionId: 'worker-session',
      executionNodeId: 'macpro',
      ownerPrincipalId: 'owner',
      generation: 'generation',
      leaseId: 'lease',
      commandId: 'command',
    },
  };
  const view = Object.create(NativeSessionView.prototype) as View & {
    connect(): Promise<void>;
    worker: typeof worker;
  };
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    requestUpdate: () => undefined,
    schedule: () => undefined,
    // A fresh mount, as the terminal's tab switch makes it: no scope read yet.
    fixture: { read: async () => undefined },
    storageScope: '',
    revision: 0,
    worker,
  });
  stored.clear();
  // The standalone conversation's last selection, which connect() reads first.
  stored.set('farmslot-native:fixture:selected', 'other-session');
  stored.set('farmslot-native:fixture:selected-node', 'local');
  queueNativeChatContext(nativeWorkerAttemptKey(worker), '```\nerror: a.rs:3\n```');
  Object.assign(view, { storageScope: 'fixture' });
  stored.set(view.sessionKey('draft:worker-session'), 'look at this:');
  Object.assign(view, { storageScope: '' });

  await view.connect();

  assert.equal(view.draft, 'look at this:\n\n```\nerror: a.rs:3\n```');
  Object.assign(view, { storageScope: 'fixture' });
  assert.equal(stored.get(view.sessionKey('draft:worker-session')), view.draft);
  assert.equal(stored.has(view.sessionKey('draft:other-session')), false);
});

test('Edit removes the queued message, and the composer gets its text back', async () => {
  const queued: NativeCommandReceipt = {
    commandId: 'queued',
    generation: 'generation',
    state: 'pending',
    queued: true,
    submitted: false,
    accepted: false,
  };
  const removed = {
    ...queued,
    queued: false,
    state: 'failed' as const,
    outcome: 'cancelled' as const,
  };
  const requests: Array<[string, unknown]> = [];
  const edit = async (cancelQueued: boolean) => {
    const view = makeView(removed, 'typed meanwhile');
    const session = page(queued).session;
    Object.assign(view, {
      session: {
        ...session,
        state: 'running',
        capabilities: { ...session.capabilities, cancelQueued },
      },
      receipts: [queued],
      caughtUp: true,
      busy: false,
      api: {
        request: async (method: string, params: unknown) => {
          requests.push([method, params]);
          return { receipt: removed };
        },
      },
    });
    const { cancelQueuedFollowUp } =
      await import('./native-session-view/native-session-view-composer-effects.js');
    const [item] = resolveNativeQueuedFollowUps({
      session: { ...session, state: 'running' },
      localCommand: [],
      receipts: [queued],
      events: [],
    });
    await cancelQueuedFollowUp(view as View & InstanceType<typeof NativeSessionView>, item!);
    return view;
  };
  // A session on an older host cannot remove it: no request, and the message stays.
  const older = await edit(false);
  assert.deepEqual(requests, []);
  assert.equal(older.pendingCommands[0]?.commandId, 'queued');
  const view = await edit(true);
  assert.deepEqual(requests, [
    [
      Methods.NATIVE_SESSION_CANCEL,
      { sessionId: 'session', executionNodeId: 'local', commandId: 'queued' },
    ],
  ]);
  await view.poll();
  assert.deepEqual(view.pendingCommands, []);
  assert.equal(view.draft, `${text}\n\ntyped meanwhile`);
});

test('prompt-first creation sends the first message once and keeps its delivery id', async () => {
  stored.clear();
  const result = page(receipt(false));
  result.session.state = 'idle';
  result.session.runner = 'codex';
  const calls: Array<{ method: string; params: unknown }> = [];
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const api: NativeSessionApi = {
    async request<T>(
      method: Parameters<NativeSessionApi['request']>[0],
      params?: unknown,
    ): Promise<T> {
      calls.push({ method, params });
      if (method === Methods.NATIVE_SESSION_CREATE) {
        await pending;
        return { session: result.session } as T;
      }
      if (method === Methods.NATIVE_SESSION_SEND) return { accepted: true } as T;
      throw new Error(`Unexpected test RPC ${method}`);
    },
  };
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    catalog: {
      runners: [
        {
          id: 'codex',
          models: [{ id: 'gpt-6.1-sol' }],
          defaultModel: 'gpt-6.1-sol',
          efforts: [],
          defaultEffort: null,
          allowCustomModels: false,
        },
      ],
    },
  });
  const view = new NativeSessionView();
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    api,
    fixture: {
      catalog: async () => ({ runners: [], contexts: [] }),
      list: async () => ({ sessions: [] }),
      read: async () => result,
    },
    connected: true,
    profileReady: true,
    catalog: {
      runners: [],
      contexts: [],
      executionNodes: [{ executionNodeId: 'local', label: 'local', homeDirectory: '/fixture' }],
    },
    customCwd: true,
    executionPicker: picker,
    cwd: '/fixture',
    executionNodeId: 'local',
    prompt: 'Read the workspace',
    approvalMode: 'bypass',
    revision: 0,
    requestUpdate: () => undefined,
    selectRouted(id: string) {
      Object.assign(this, { selectedId: id, busy: false, revision: 1 });
    },
    sessionKey: (key: string) => `prompt-first:${key}`,
    refreshSessions: async () => undefined,
    schedule: () => undefined,
  });
  const create = Reflect.get(view, 'create');
  assert.equal(typeof create, 'function');
  const first = create.call(view);
  await create.call(view);
  assert.equal(calls.length, 1, 'a second Enter must not start another session');
  release?.();
  await first;
  assert.deepEqual(
    calls.map((call) => call.method),
    [Methods.NATIVE_SESSION_CREATE, Methods.NATIVE_SESSION_SEND],
  );
  assert.equal((calls[0].params as { approvalMode?: string }).approvalMode, 'bypass');
  const command = JSON.parse(stored.get('prompt-first:outbox:session') ?? '[]')[0];
  assert.equal(command.text, 'Read the workspace');
  assert.equal(command.sessionId, result.session.id);
  assert.match(command.commandId, /^[0-9a-f-]{36}$/);
  assert.equal(Reflect.get(view, 'prompt'), '');
  assert.equal(
    Reflect.get(view, 'busy'),
    false,
    'creating and first delivery release the same transition',
  );
});

test('embedded launch controls keep the current route and New restores the target', () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#runs?projects=terminal' };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_state: unknown, _unused: string, url: string) {
        location.hash = url;
      },
    },
  });
  try {
    const view = new NativeSessionView();
    Object.assign(view, {
      cwd: '/workspace/custom',
      executionNodeId: 'mini',
      customCwd: true,
      requestUpdate: () => undefined,
      schedule: () => undefined,
    });
    Reflect.get(view, 'syncLaunchUrl').call(view);
    assert.equal(location.hash, '#runs?projects=terminal');
    location.hash = '#native?cwd=%2Fworkspace%2Fcustom&custom=true&executionNodeId=mini';
    Reflect.get(view, 'selectRouted').call(view, 'existing', 'mini');
    Reflect.get(view, 'selectRouted').call(view, '');
    assert.equal(new URLSearchParams(location.hash.split('?')[1]).get('executionNodeId'), 'mini');
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
    else Reflect.deleteProperty(globalThis, 'history');
  }
});

test('launcher URL restores a permitted custom model', () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { hash: '#native?runner=codex&model=custom-provider-model' },
  });
  try {
    const catalog: NativeSessionCatalogResult = {
      runners: [
        { runner: 'codex', models: ['listed'], defaultModel: 'listed', modes: ['default'] },
      ],
      contexts: [],
    };
    const view = new NativeSessionView();
    Object.assign(view, {
      catalog,
      requestUpdate: () => undefined,
      executionPicker: new ReviewDispatchViewModel({
        context: { allowedActions: ['chat'] },
        catalog: catalogForNativeRunners(catalog.runners),
      }),
    });
    Reflect.get(view, 'updated').call(view, new Map());
    assert.equal(Reflect.get(view, 'model'), 'custom-provider-model');
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
  }
});

test('launcher URL omits the default bypass and round-trips an explicit ask', () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#native' };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_state: unknown, _unused: string, url: string) {
        location.hash = url;
      },
    },
  });
  const catalog: NativeSessionCatalogResult = {
    runners: [{ runner: 'codex', models: ['listed'], defaultModel: 'listed', modes: ['default'] }],
    contexts: [],
  };
  const launcher = () => {
    const view = new NativeSessionView();
    Object.assign(view, {
      catalog,
      cwd: '/workspace',
      requestUpdate: () => undefined,
      schedule: () => undefined,
      executionPicker: new ReviewDispatchViewModel({
        context: { allowedActions: ['chat'] },
        catalog: catalogForNativeRunners(catalog.runners),
      }),
    });
    return view;
  };
  const approvalParam = () => new URLSearchParams(location.hash.split('?')[1]).get('approvalMode');
  try {
    const view = launcher();
    assert.equal(Reflect.get(view, 'approvalMode'), 'bypass');
    Reflect.get(view, 'syncLaunchUrl').call(view);
    assert.equal(approvalParam(), null);
    Reflect.set(view, 'approvalMode', 'ask');
    Reflect.get(view, 'syncLaunchUrl').call(view);
    assert.equal(approvalParam(), 'ask');

    const restored = launcher();
    Reflect.get(restored, 'updated').call(restored, new Map());
    assert.equal(Reflect.get(restored, 'approvalMode'), 'ask');

    location.hash = '#native?approvalMode=bypass';
    const legacy = launcher();
    Reflect.set(legacy, 'approvalMode', 'ask');
    Reflect.get(legacy, 'updated').call(legacy, new Map());
    assert.equal(Reflect.get(legacy, 'approvalMode'), 'bypass');
    Reflect.get(legacy, 'syncLaunchUrl').call(legacy);
    assert.equal(approvalParam(), null);
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
    else Reflect.deleteProperty(globalThis, 'history');
  }
});

test('Terminals embeds the shared native launcher without losing its type, machine or session URL', () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const location = { hash: '#terminal?view=new&transport=native' };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState(_state: unknown, _unused: string, url: string) {
        location.hash = url;
      },
    },
  });
  try {
    const view = new NativeSessionView();
    Object.assign(view, {
      navigationRoute: 'terminal',
      cwd: '/Users/operator/project',
      executionNodeId: 'mini',
      customCwd: true,
      requestUpdate: () => undefined,
      schedule: () => undefined,
    });
    Reflect.get(view, 'syncLaunchUrl').call(view);
    assert.match(location.hash, /^#terminal\?/);
    let params = new URLSearchParams(location.hash.split('?')[1]);
    assert.equal(params.get('view'), 'new');
    assert.equal(params.get('transport'), 'native');
    assert.equal(params.get('executionNodeId'), 'mini');
    assert.equal(params.get('cwd'), '/Users/operator/project');
    Reflect.get(view, 'selectRouted').call(view, 'created-session', 'mini');
    params = new URLSearchParams(location.hash.split('?')[1]);
    assert.match(location.hash, /^#terminal\?/);
    assert.equal(params.get('sessionId'), 'created-session');
    assert.equal(params.get('executionNodeId'), 'mini');
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    if (previousHistory) Object.defineProperty(globalThis, 'history', previousHistory);
    else Reflect.deleteProperty(globalThis, 'history');
  }
});

test('the shared launcher prefills the requested machine rather than the first catalog choice', () => {
  const view = new NativeSessionView();
  const catalog: NativeSessionCatalogResult = {
    runners: [],
    contexts: [
      { cwd: '/Users/first', executionNodeId: 'macpro', label: 'Home' },
      { cwd: '/Users/chosen', executionNodeId: 'mini', label: 'Home' },
    ],
  };
  Object.assign(view, { catalog, initialExecutionNodeId: 'mini' });
  assert.equal(Reflect.get(view, 'defaultLaunchChoice').executionNodeId, 'mini');
  Object.assign(view, { initialExecutionNodeId: 'offline' });
  assert.equal(Reflect.get(view, 'defaultLaunchChoice'), undefined);
});

test('a create timeout keeps the prompt and gives one short next step', async () => {
  const view = new NativeSessionView();
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    connected: true,
    creating: true,
    profileReady: true,
    prompt: 'Keep this prompt',
    cwd: '/workspace',
    executionNodeId: 'local',
    catalog: { runners: [], contexts: [{ label: 'Workspace', cwd: '/workspace' }] },
    fixture: {},
    api: {
      request: async () => {
        throw new GatewayRequestTimeoutError(
          'Request native.session.create timed out after 15000ms',
        );
      },
    },
  });
  await Reflect.get(view, 'create').call(view);
  assert.equal(Reflect.get(view, 'prompt'), 'Keep this prompt');
  assert.equal(
    Reflect.get(view, 'error'),
    'Session start was not confirmed. Check Sessions before trying again.',
  );
});

test('an unavailable node is quiet beside its choices, without a page-level raw error', () => {
  const view = new NativeSessionView();
  Object.assign(view, {
    connected: true,
    creating: true,
    catalog: {
      runners: [],
      contexts: [],
      executionNodes: [
        {
          executionNodeId: 'mini',
          label: 'mini',
          unavailableReason: 'Native observation source unavailable: socket disconnected',
        },
      ],
    },
    unavailableNodes: [
      {
        executionNodeId: 'mini',
        message: 'Native observation source unavailable: socket disconnected',
      },
    ],
  });
  const output = litText(Reflect.get(view, 'render').call(view));
  assert.match(output, /mini.*Unavailable/s);
  // The raw reason is only the tooltip of that node's own button.
  const tooltip = 'title=Native observation source unavailable: socket disconnected';
  assert.equal(output.split(tooltip).length, 2);
  assert.doesNotMatch(
    output.replace(tooltip, ''),
    /Session inventory is incomplete|socket disconnected|native-target-unavailable/,
  );
});

test('the addressed session keeps URL message and file disclosures during initialization', (t) => {
  const original = new Map(
    ['location', 'history'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const location = {
    hash: '#native?sessionId=worker-session&executionNodeId=macpro&messages=command-a&turnFiles=1%3Aa.ts&folds=7,!9',
  };
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      pushState(_data: unknown, _title: string, url: string) {
        location.hash = url;
      },
    },
  });
  const view = new NativeSessionView();
  Object.defineProperty(view, 'schedule', { value: () => undefined });
  const bindings = Reflect.get(view, 'displayChoices');
  bindings.hostConnected();
  t.after(() => {
    bindings.hostDisconnected();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  Reflect.get(view, 'select').call(view, 'worker-session', 'macpro');
  bindings.hostUpdate();
  assert.deepEqual([...Reflect.get(view, 'expandedMessages')], ['command-a']);
  assert.deepEqual([...Reflect.get(view, 'openTurnFiles')], ['1:a.ts']);
  assert.match(location.hash, /messages=command-a/);
  assert.equal(Reflect.get(view, 'foldOpen').get(7), true);
  assert.equal(Reflect.get(view, 'foldOpen').get(9), false);

  // Compact embedded Slot View worker preserves URL message, turn-file, and fold disclosures.
  const compactWorker = new NativeSessionView();
  compactWorker.compact = true;
  compactWorker.worker = {
    runId: 'run-disclosure-1',
    contextId: 'ctx-1',
    label: 'Bugfix',
    readOnly: false,
    binding: {
      sessionId: 'worker-session',
      executionNodeId: 'macpro',
      ownerPrincipalId: 'owner',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      generation: 'gen-1',
      acceptedAt: '2026-12-07T00:00:00Z',
    },
  };
  Object.defineProperty(compactWorker, 'schedule', { value: () => undefined });
  const compactBindings = Reflect.get(compactWorker, 'displayChoices');
  compactBindings.hostConnected();
  t.after(() => compactBindings.hostDisconnected());
  Reflect.get(compactWorker, 'select').call(compactWorker, 'worker-session', 'macpro');
  compactBindings.hostUpdate();
  assert.deepEqual([...Reflect.get(compactWorker, 'expandedMessages')], ['command-a']);
  assert.deepEqual([...Reflect.get(compactWorker, 'openTurnFiles')], ['1:a.ts']);
  assert.equal(Reflect.get(compactWorker, 'foldOpen').get(7), true);
  assert.equal(Reflect.get(compactWorker, 'foldOpen').get(9), false);
});

test('approval choice is independent of planning and hidden for managed workers', () => {
  const view = new NativeSessionView();
  Object.assign(view, { approvalMode: 'bypass', mode: 'plan' });
  const text = litText(Reflect.get(view, 'renderApprovalMode').call(view));
  assert.match(text, /Tool approvals/);
  assert.match(text, /Bypass \/ yolo/);
  assert.equal(Reflect.get(view, 'mode'), 'plan');
  Object.assign(view, { worker: { runId: 'worker' } });
  assert.equal(litText(Reflect.get(view, 'renderApprovalMode').call(view)), '');
});

test('one press picks an approval mode: in the form, and in an idle session', async () => {
  const press = (view: object, session: unknown, index: number) => {
    const control = Reflect.get(view, 'renderApprovalMode').call(view, session);
    const click = litBindings(control, '@click=')[index];
    assert(typeof click === 'function');
    Reflect.apply(click, undefined, []);
  };
  const synced = mock.fn();
  const form = new NativeSessionView();
  Object.assign(form, { approvalMode: 'bypass', syncLaunchUrl: synced });
  press(form, undefined, 1);
  assert.equal(synced.mock.callCount(), 0, 'pressing the chosen mode changes nothing');
  press(form, undefined, 0);
  assert.equal(Reflect.get(form, 'approvalMode'), 'ask');
  assert.equal(synced.mock.callCount(), 1);

  const proof = approvalComposer('bypass');
  try {
    const { session } = proof.snapshot;
    press(proof.view, session, 1);
    assert.equal(proof.requestedMode(), undefined, 'the chosen mode sends no request');
    press(proof.view, session, 0);
    assert.equal(proof.requestedMode(), 'ask');
    proof.acknowledge({ ...session, approvalMode: 'ask' });
    const fixed = {
      ...session,
      capabilities: { ...session.capabilities, approvalModes: undefined },
    };
    const control = Reflect.get(proof.view, 'renderApprovalMode').call(proof.view, fixed);
    assert.deepEqual(litBindings(control, '?disabled='), [true, true], 'a runner without modes');
  } finally {
    proof.disconnect();
  }
});

test('a session saved before approval modes resumes and displays as ask', async () => {
  const legacy = page(receipt(false)).session;
  assert.equal(legacy.approvalMode, undefined);
  const created: unknown[] = [];
  const view = new NativeSessionView();
  Object.assign(view, {
    approvalMode: 'bypass',
    connected: true,
    caughtUp: true,
    session: legacy,
    fixture: { catalog: async () => ({ runners: [], contexts: [] }) },
    api: {
      async request(method: string, params: unknown) {
        created.push(params);
        throw new Error(`Stop after ${method}`);
      },
    },
  });
  const control = Reflect.get(view, 'renderApprovalMode').call(view, legacy);
  assert.deepEqual(litBindings(control, 'aria-pressed='), ['true', 'false']);
  await view.create(legacy);
  assert.equal((created[0] as { approvalMode?: string }).approvalMode, 'ask');
});

test('an unconfirmed approval mode has an explicit retry for that same selection', async () => {
  const snapshot = page(receipt(false));
  snapshot.session.state = 'idle';
  snapshot.session.approvalMode = 'ask';
  snapshot.session.approvalModePending = 'bypass';
  snapshot.session.capabilities.approvalModes = ['ask', 'bypass'];
  const calls: Array<{ method: string; params: unknown }> = [];
  const view = new NativeSessionView();
  const api: NativeSessionApi = {
    async request<T>(
      method: Parameters<NativeSessionApi['request']>[0],
      params?: unknown,
    ): Promise<T> {
      calls.push({ method, params });
      return {
        session: { ...snapshot.session, approvalMode: 'bypass', approvalModePending: undefined },
      } as T;
    },
  };
  Object.assign(view, {
    session: snapshot.session,
    caughtUp: true,
    connected: true,
    api,
    fixture: {
      catalog: async () => ({ runners: [], contexts: [] }),
      list: async () => ({ sessions: [] }),
      read: async () => snapshot,
    },
    schedule: () => undefined,
  });
  const rendered = Reflect.get(view, 'renderApprovalMode').call(view, snapshot.session);
  assert.match(litText(rendered), /Retry approval change/);
  assert.equal(Reflect.get(view, 'inputAllowed'), false);
  assert.deepEqual(litBindings(rendered, 'aria-pressed='), ['false', 'true']);
  const click = litButtonClick(rendered, 'native-approval-retry');
  assert(click);
  click();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    {
      method: Methods.NATIVE_SESSION_SET_APPROVAL_MODE,
      params: {
        sessionId: snapshot.session.id,
        executionNodeId: snapshot.session.executionNodeId,
        approvalMode: 'bypass',
      },
    },
  ]);
});

function approvalComposer(initialMode: NativeApprovalMode) {
  const snapshot = page(receipt(false));
  snapshot.session.state = 'idle';
  snapshot.session.approvalMode = initialMode;
  snapshot.session.capabilities.approvalModes = ['ask', 'bypass'];
  const streamCursor = {
    sessionId: snapshot.session.id,
    executionNodeId: snapshot.session.executionNodeId,
    generation: snapshot.session.generation,
    hostGeneration: 'host',
    sequence: 0,
  };
  let state: NativeConversationState = {
    status: 'ready',
    conversation: streamCursor,
    subscriptionId: 'original-subscription',
    data: {
      ...snapshot,
      historyBefore: 0,
      truncated: false,
      streamCursor,
      historyRead: { pageReadCount: 0, pageAfters: [] },
      retainedBytes: 0,
    },
  };
  let changed: ((value: NativeConversationState) => void) | undefined;
  const retry = mock.fn<NativeConversationCache['retry']>();
  const readSessionFromHost = mock.fn(async () => {
    assert(state.data);
    return state.data.session;
  });
  const conversations: NativeConversationCache = {
    observe(_target, listener) {
      changed = listener;
      listener(state);
      return () => {
        changed = undefined;
      };
    },
    read: () => state,
    readSessionFromHost,
    retry,
  };
  const publish = (
    session: NativeSessionReadResult['session'],
    subscriptionId = state.subscriptionId,
  ) => {
    assert(state.data);
    state = { ...state, subscriptionId, data: { ...state.data, session } };
    changed?.(state);
  };
  let request:
    | {
        mode: NativeApprovalMode;
        acknowledge: (session: NativeSessionReadResult['session']) => void;
      }
    | undefined;
  const view = new NativeSessionView();
  Object.defineProperty(view, 'isConnected', { value: true });
  Object.assign(view, {
    connected: true,
    followTimeline: () => undefined,
    selectedId: snapshot.session.id,
    selectedNodeId: snapshot.session.executionNodeId,
    fixture: {
      catalog: async () => ({ runners: [], contexts: [] }),
      list: async () => ({ sessions: [] }),
      read: async () => snapshot,
      conversations,
    } satisfies NativeSessionFixture,
    api: {
      async request<T>(
        method: Parameters<NativeSessionApi['request']>[0],
        params: { approvalMode: NativeApprovalMode },
      ): Promise<T> {
        assert.equal(method, Methods.NATIVE_SESSION_SET_APPROVAL_MODE);
        assert.equal(request, undefined, 'the preceding RPC has settled');
        const session = await new Promise<NativeSessionReadResult['session']>((acknowledge) => {
          request = { mode: params.approvalMode, acknowledge };
        });
        request = undefined;
        return { session } as T;
      },
    } satisfies NativeSessionApi,
  });
  Reflect.get(view, 'observeHistory').call(view);
  return {
    view,
    snapshot,
    conversations,
    publish,
    retry,
    readSessionFromHost,
    observe: (overrides: Partial<NativeConversationState>) => changed?.({ ...state, ...overrides }),
    observedSession: () => state.data?.session,
    change: (mode: NativeApprovalMode): Promise<void> =>
      Reflect.get(view, 'setApprovalMode').call(view, mode),
    requestedMode: () => request?.mode,
    acknowledge: (session: NativeSessionReadResult['session']) => {
      assert(request);
      assert.equal(request.mode, session.approvalMode);
      request.acknowledge(session);
    },
    composerDisabled: () =>
      litBinding(view.render(), /data-testid="native-message"\s*\?disabled=$/),
    disconnect: () => Reflect.get(view, 'historyStop')?.(),
  };
}

test('the native message composer is ready when approvals are acknowledged before history refreshes', async () => {
  const {
    view,
    snapshot,
    publish,
    observe,
    observedSession,
    change,
    acknowledge,
    composerDisabled,
    disconnect,
  } = approvalComposer('ask');
  const pending = { ...snapshot.session, approvalModePending: 'bypass' } as const;
  const confirmed = { ...snapshot.session, approvalMode: 'bypass' } as const;
  try {
    assert.equal(composerDisabled(), false);
    const changing = change('bypass');
    publish(pending);
    assert.equal(composerDisabled(), true, 'disabled while the policy is pending');
    acknowledge(confirmed);
    await changing;
    assert.equal(observedSession(), pending, 'the stream has not confirmed the change yet');
    assert.equal(composerDisabled(), false, 'enabled immediately after the mutation');

    observe({ loadingEarlier: true });
    assert.equal(composerDisabled(), false, 'enabled while older history loads');
    observe({ prependedEvents: snapshot.events });
    assert.equal(composerDisabled(), false, 'enabled when older history arrives');
    observe({ status: 'stale' });
    assert.equal(composerDisabled(), true, 'disabled for stale history even before confirmation');
    observe({});
    assert.equal(composerDisabled(), false, 'enabled on current history again');

    publish({ ...confirmed });
    assert.equal(composerDisabled(), false, 'enabled after the history refresh');
    publish({ ...confirmed, approvalModePending: 'ask' });
    assert.equal(composerDisabled(), true, 'disabled for a newer pending policy');
    publish({ ...confirmed });
    Reflect.set(view, 'connected', false);
    assert.equal(composerDisabled(), true, 'disabled after disconnect');
  } finally {
    disconnect();
  }
});

test('a delayed approval confirmation cannot expose Send under an older policy', async () => {
  const proof = approvalComposer('bypass');
  const ask = { ...proof.snapshot.session, approvalMode: 'ask' } as const;
  const bypass = { ...ask, approvalMode: 'bypass' } as const;
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  const pickerDisabled = () =>
    litBinding(
      Reflect.get(proof.view, 'renderApprovalMode').call(
        proof.view,
        Reflect.get(proof.view, 'session'),
      ),
      '?disabled=',
    );
  const visiblePolicy = () => Reflect.get(proof.view, 'session')?.approvalMode;
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  try {
    const first = proof.change('ask');
    proof.publish({ ...bypass, approvalModePending: 'ask' });
    proof.acknowledge(ask);
    await first;
    assert.equal(visiblePolicy(), 'ask');
    assert.equal(sendDisabled(), false);
    const pickerWaiting = pickerDisabled();

    let second = proof.change('bypass');
    if (proof.requestedMode() === 'bypass') {
      // On the old view, the second RPC is accepted before history confirms the first.
      proof.acknowledge(bypass);
      await second;
      proof.publish({ ...ask });
      assert.ok(
        sendDisabled() === true || visiblePolicy() === 'bypass',
        'the delayed Ask confirmation cannot expose Send when the host has acknowledged Bypass',
      );
    }
    await second;
    assert.equal(
      pickerWaiting,
      true,
      'wait for the first history confirmation before changing again',
    );
    assert.equal(proof.requestedMode(), undefined);
    proof.publish({ ...ask });
    assert.equal(pickerDisabled(), false);

    second = proof.change('bypass');
    proof.publish({ ...ask, approvalModePending: 'bypass' });
    assert.equal(sendDisabled(), true);
    proof.acknowledge(bypass);
    await second;
    assert.equal(visiblePolicy(), 'bypass');
    assert.equal(sendDisabled(), false);

    proof.publish({ ...ask });
    assert.equal(
      sendDisabled(),
      true,
      'Send stays disabled if the same-generation stream disagrees',
    );
    assert.equal(pickerDisabled(), true);
    proof.publish({ ...bypass });
    assert.equal(visiblePolicy(), 'bypass');
    assert.equal(sendDisabled(), false);
    assert.equal(pickerDisabled(), false);
  } finally {
    proof.disconnect();
  }
});

test('fresh history restores the composer when it skips an acknowledged approval mode', async () => {
  const proof = approvalComposer('bypass');
  const bypass = proof.snapshot.session;
  const ask = { ...bypass, approvalMode: 'ask' } as const;
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  try {
    const changing = proof.change('ask');
    proof.publish({ ...bypass, approvalModePending: 'ask' });
    proof.acknowledge(ask);
    await changing;
    assert.equal(sendDisabled(), false);

    // An older frame on the original stream cannot supersede the acknowledgement.
    proof.publish({ ...bypass });
    assert.equal(sendDisabled(), true);

    // Rebinding an observer does not replace the cache's active subscription.
    proof.observe({
      status: 'loading',
      data: undefined,
      conversation: undefined,
      subscriptionId: undefined,
    });
    proof.publish({ ...bypass });
    assert.equal(sendDisabled(), true);

    // The cache removes conversation authority before reattaching. The new subscription
    // can replay the latest policy in the same generation with the same event cursor.
    proof.observe({ status: 'stale', conversation: undefined, subscriptionId: undefined });
    assert.equal(sendDisabled(), true);
    proof.publish({ ...bypass }, 'fresh-subscription');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(proof.composerDisabled(), false, 'fresh history restores the composer');
    assert.equal(sendDisabled(), false, 'Send uses the superseding policy');
    assert.equal(Reflect.get(proof.view, 'session')?.approvalMode, 'bypass');

    const next = proof.change('ask');
    assert.equal(proof.requestedMode(), 'ask', 'fresh history unlocks approval changes');
    proof.acknowledge(ask);
    await next;
  } finally {
    proof.disconnect();
  }
});

test('a skipped approval confirmation refreshes the conflicting subscription once', async () => {
  const proof = approvalComposer('bypass');
  const bypass = proof.snapshot.session;
  const ask = { ...bypass, approvalMode: 'ask' } as const;
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  try {
    const changing = proof.change('ask');
    proof.publish({ ...bypass, approvalModePending: 'ask' });
    proof.acknowledge(ask);
    await changing;
    assert.equal(sendDisabled(), false, 'the RPC acknowledgement enables Send');
    assert.equal(proof.retry.mock.callCount(), 0);

    // The same subscription can coalesce away the Ask confirmation and deliver Bypass.
    proof.publish({ ...bypass });
    proof.publish({ ...bypass });
    assert.equal(sendDisabled(), true, 'a conflicting frame alone cannot authorize Send');
    await Promise.resolve();
    assert.equal(proof.retry.mock.callCount(), 1, 'request fresh authority without a disconnect');
    assert.deepEqual(proof.retry.mock.calls[0].arguments, [
      { sessionId: bypass.id, executionNodeId: bypass.executionNodeId },
    ]);

    proof.publish({ ...bypass });
    await Promise.resolve();
    assert.equal(proof.retry.mock.callCount(), 1, 'subsequent frames do not restart the request');
    assert.equal(sendDisabled(), true);

    proof.publish({ ...bypass }, 'replacement-subscription');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(proof.composerDisabled(), false);
    assert.equal(sendDisabled(), false, 'the fresh snapshot authorizes Send');
    assert.equal(Reflect.get(proof.view, 'session')?.approvalMode, 'bypass');
  } finally {
    proof.disconnect();
  }
});

test('an approval reply requests fresh history if the conflicting frame arrived first', async () => {
  const proof = approvalComposer('bypass');
  const bypass = proof.snapshot.session;
  const ask = { ...bypass, approvalMode: 'ask' } as const;
  try {
    const changing = proof.change('ask');
    proof.publish({ ...bypass });
    proof.acknowledge(ask);
    await changing;
    assert.equal(proof.composerDisabled(), true);
    assert.equal(proof.retry.mock.callCount(), 1);
    proof.publish({ ...bypass }, 'replacement-subscription');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(proof.composerDisabled(), false);
  } finally {
    proof.disconnect();
  }
});

test('a replacement viewer on a shared stream cannot enable Send using a lagging replay', async () => {
  const proof = approvalComposer('ask');
  const ask = proof.snapshot.session;
  const bypass = { ...ask, approvalMode: 'bypass' } as const;
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  proof.readSessionFromHost.mock.mockImplementationOnce(async () => bypass);
  try {
    const changing = proof.change('bypass');
    proof.publish({ ...ask }); // A delayed frame arrives while the mutation is in flight.
    proof.acknowledge(bypass);
    await changing;
    assert.equal(sendDisabled(), true);

    // A second viewer holds the gateway source open. The new viewer replays its old
    // metadata at the same cursor and generation while the host is already on Bypass.
    proof.publish({ ...ask }, 'replacement-viewer');
    assert.equal(sendDisabled(), true, 'the new viewer ID does not authorize Send');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(proof.readSessionFromHost.mock.callCount(), 1);
    assert.equal(sendDisabled(), true, 'the host policy disagrees with the replay');

    proof.observe({ loadingEarlier: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      proof.readSessionFromHost.mock.callCount(),
      1,
      'paging reuses the checked snapshot',
    );

    proof.publish({ ...bypass }, 'replacement-viewer');
    assert.equal(sendDisabled(), false, 'the stream now matches the acknowledged policy');
    assert.equal(Reflect.get(proof.view, 'session')?.approvalMode, 'bypass');
  } finally {
    proof.disconnect();
  }
});

test('a coalesced pending approval exposes Retry after host verification', async () => {
  const proof = approvalComposer('bypass');
  const bypass = proof.snapshot.session;
  const ask = { ...bypass, approvalMode: 'ask' } as const;
  const pending = { ...ask, approvalModePending: 'bypass' } as const;
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  const retrySelector = /data-testid="native-approval-retry"\s*\?disabled=$/;
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  try {
    const changing = proof.change('ask');
    proof.publish({ ...bypass, approvalModePending: 'ask' });
    proof.acknowledge(ask);
    await changing;
    assert.equal(sendDisabled(), false);

    // A second viewer tried Bypass and the runner rejected it. The stream skipped
    // the settled Ask frame and published the host's persistent Bypass intent.
    proof.publish(pending);
    assert.equal(sendDisabled(), true);
    await Promise.resolve();
    assert.equal(proof.retry.mock.callCount(), 1);

    proof.readSessionFromHost.mock.mockImplementationOnce(async () => pending);
    proof.publish({ ...bypass }, 'replacement-viewer');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sendDisabled(), true, 'a differing replay remains fenced');
    proof.publish({ ...pending }, 'replacement-viewer');
    assert.equal(sendDisabled(), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      litBinding(proof.view.render(), retrySelector),
      false,
      'a host-verified pending policy has an enabled Retry button',
    );
    assert.equal(proof.readSessionFromHost.mock.callCount(), 2);
    assert.equal(proof.composerDisabled(), true);
    assert.equal(
      sendDisabled(),
      true,
      'host confirmation of the pending intent cannot enable Send',
    );

    const retrying = proof.change('bypass');
    assert.equal(proof.requestedMode(), 'bypass');
    assert.equal(litBinding(proof.view.render(), retrySelector), true);
    proof.acknowledge(bypass);
    await retrying;
    proof.publish({ ...bypass }, 'replacement-viewer');
    assert.equal(sendDisabled(), false);
  } finally {
    proof.disconnect();
  }
});

test('saved history keeps the failed policy check retryable until a new viewer verifies it', async () => {
  const proof = approvalComposer('bypass');
  const bypass = proof.snapshot.session;
  const ask = { ...bypass, approvalMode: 'ask' } as const;
  const pending = { ...ask, approvalModePending: 'bypass' } as const;
  const cache = createGatewayResourceCache({
    transport: new ResourceCacheConformanceTransport({
      gatewayUrl: 'ws://native-approval-retry.invalid',
      principalId: 'offline-native-owner',
      principalGeneration: 0,
    }),
    store: createMemoryResourceStore(),
  });
  offlineCache = Object.defineProperty(cache, 'conversations', { value: proof.conversations });
  const status = () => litBinding(proof.view.render(), '.context=') as NativeReadStatusRowContext;
  const sendDisabled = () =>
    litBinding(proof.view.render(), /data-testid="native-send"\s*\?disabled=$/);
  const retry = () =>
    litBinding(renderNativeReadStatus(status()), /data-testid="native-refresh"\s*@click=$/);
  const message = 'Host policy verification timed out';
  Reflect.set(proof.view, 'draft', 'A message ready to send');
  try {
    const changing = proof.change('ask');
    proof.publish({ ...bypass, approvalModePending: 'ask' });
    proof.acknowledge(ask);
    await changing;

    proof.readSessionFromHost.mock.mockImplementationOnce(async () => {
      throw new Error(message);
    });
    proof.publish(pending, 'replacement-viewer');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(status().readError, message);
    assert.equal(typeof retry(), 'function');

    proof.observe({ prependedEvents: proof.snapshot.events });
    assert.equal(status().readError, message, 'paging preserves the active replay error');
    assert.equal(proof.readSessionFromHost.mock.callCount(), 1);
    assert.equal(sendDisabled(), true);

    proof.retry.mock.mockImplementationOnce(() => proof.publish({ ...pending }, 'retried-viewer'));
    const click = retry();
    assert(typeof click === 'function');
    click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(proof.retry.mock.callCount(), 1);
    assert.equal(proof.readSessionFromHost.mock.callCount(), 2);
    assert.equal(status().readError, '');
    assert.equal(retry(), undefined);
    assert.equal(
      litBinding(proof.view.render(), /data-testid="native-approval-retry"\s*\?disabled=$/),
      false,
    );
    assert.equal(sendDisabled(), true);
  } finally {
    proof.disconnect();
    offlineCache = undefined;
    await cache.dispose();
  }
});

test('a streamed delta computes rows once per render and re-renders only its own message', () => {
  const snapshot = page(receipt(true));
  snapshot.session.state = 'running';
  const event = (
    sequence: number,
    fields: Partial<NativeSessionReadResult['events'][number]>,
  ): NativeSessionReadResult['events'][number] => ({
    sessionId: 'session',
    generation: 'generation',
    sequence,
    at: '2026-09-12T08:00:00Z',
    type: 'text.delta',
    ...fields,
  });
  const events = [
    event(1, { type: 'command.submitted', commandId: 'first', text: 'First?' }),
    event(2, { commandId: 'first', text: '**Earlier** answer' }),
    event(3, { type: 'turn.completed', commandId: 'first', status: 'completed' }),
    event(4, { type: 'command.submitted', commandId: 'live', text: 'Second?' }),
    event(5, { commandId: 'live', text: 'Streaming' }),
  ];
  const view = new NativeSessionView();
  Object.assign(view, {
    session: snapshot.session,
    selectedId: 'session',
    creating: false,
    caughtUp: true,
    connected: true,
    transcript: { events, cursor: 5 },
    // A caught-up preview may act, so Implement reads the rows in the same render.
    fixture: {
      catalog: async () => ({ runners: [], contexts: [] }),
      list: async () => ({ sessions: [] }),
      read: async () => snapshot,
    },
  });
  assert.equal(Reflect.get(view, 'inputAllowed'), true);
  let rowReads = 0;
  const timelineRows = Reflect.get(view, 'timelineRows');
  Reflect.set(view, 'timelineRows', () => {
    rowReads++;
    return timelineRows.call(view);
  });
  // The timeline's rows sit inside repeat(), which the template helpers do not open: render, then
  // render each row the timeline shows.
  const messages = () => {
    Reflect.get(view, 'render').call(view);
    const rows: NativeTimelineRow[] = Reflect.get(view, 'rows');
    return rows.flatMap((row) =>
      row.kind === 'entry'
        ? litBindings(
            Reflect.get(view, 'renderEntry').call(view, row.entry, snapshot.session),
            '.message=',
          )
        : [],
    );
  };
  const before = messages();
  assert.equal(rowReads, 1);
  assert.equal(before.length, 2);
  // The conversation cache merges a delta into the last event, as a new object.
  const merged = { ...events[4], text: 'Streaming more' };
  Reflect.set(view, 'transcript', { events: [...events.slice(0, 4), merged], cursor: 6 });
  const after = messages();
  assert.equal(rowReads, 2);
  assert.equal(after[0], before[0], 'the unchanged answer passes the same message object');
  assert.notEqual(after[1], before[1]);
  assert.match(JSON.stringify(after[1]), /Streaming more/);
});

test('in Co-Pilot a request the operator has not seen scrolls its answer controls into view', () => {
  const view = new NativeSessionView();
  const scrolled: Array<{ id: string; options: unknown }> = [];
  const card = (id: string) => ({
    dataset: { requestId: id },
    scrollIntoView: (options: unknown) => scrolled.push({ id, options }),
  });
  Object.defineProperty(view, 'renderRoot', {
    value: { querySelectorAll: () => [card('other'), card('a')] },
  });
  const request = (id: string): NativeSessionEvent => ({
    sessionId: 'copilot-session',
    sequence: 1,
    generation: 'generation',
    at: '2026-11-24T00:00:00.000Z',
    type: 'approval.requested',
    request: { id, title: id },
  });
  const reveal = (previous: NativeSessionEvent[] | undefined) =>
    Reflect.get(view, 'revealNewRequests').call(view, previous);
  Reflect.set(view, 'requests', [request('a')]);
  reveal([]);
  assert.equal(scrolled.length, 0, 'Only the Co-Pilot route scrolls its panel');
  view.navigationRoute = 'copilot';
  reveal([]);
  assert.deepEqual(scrolled, [{ id: 'a', options: { block: 'end' } }]);
  reveal([request('a')]);
  Reflect.set(view, 'requests', []);
  reveal([request('a')]);
  assert.equal(scrolled.length, 1, 'Seen or resolved requests do not move the view');
});

test('interactive card segment cache preserves object identity, card drop preserves composer draft, and queued/session-scoped receipts stay isolated', async () => {
  stored.clear();
  const view = new NativeSessionView();
  const cardText = [
    'Pick a strategy:',
    '```farmslot-card',
    JSON.stringify({
      kind: 'choice',
      id: 'strategy',
      title: 'Strategy',
      questions: [{ id: 's', prompt: 'Pick', options: [{ label: 'Canary' }] }],
    }),
    '```',
  ].join('\n');

  const sessionA = {
    id: 'session-a',
    executionNodeId: 'local',
    generation: 'gen-a',
    runner: 'codex',
    state: 'running' as const,
    cwd: '/tmp/a',
    nativeSessionId: 'nat-a',
    ownerPrincipalId: 'owner',
    accountContextId: 'acct',
    hostPid: 1,
    executable: 'codex',
    version: '1',
    mode: 'default' as const,
    accountMode: 'native' as const,
    capabilities: {
      modes: ['default' as const],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };

  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'selectedId', 'session-a');
  Reflect.set(view, 'selectedNodeId', 'local');
  Reflect.set(view, 'session', sessionA);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'fixture', {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [] }),
    read: async () => ({
      session: sessionA,
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      events: [],
    }),
  });

  // 1. WeakMap cache preserves exact card object identity across rerenders with unchanged text.
  const entry = {
    key: 10,
    kind: 'assistant' as const,
    text: cardText,
    event: {
      sessionId: 'session-a',
      generation: 'gen-a',
      sequence: 10,
      at: '2026-12-02T00:00:00Z',
      type: 'text.delta' as const,
      text: cardText,
    },
  };
  const first = Reflect.get(view, 'cachedAssistantSegments').call(view, entry);
  const second = Reflect.get(view, 'cachedAssistantSegments').call(view, entry);
  assert.equal(first, second);
  const firstCardSegment = first.segments[1];
  const secondCardSegment = second.segments[1];
  assert.equal(firstCardSegment?.type, 'card');
  assert.equal(secondCardSegment?.type, 'card');
  if (firstCardSegment?.type !== 'card' || secondCardSegment?.type !== 'card') {
    throw new Error('Expected card segment');
  }
  assert.equal(firstCardSegment.card, secondCardSegment.card);

  // 2. Memoized supersession is O(1) across repeated renders with the same entries array reference.
  const entries = [entry];
  const sup1 = Reflect.get(view, 'resolveSupersededCards').call(view, entries);
  const sup2 = Reflect.get(view, 'resolveSupersededCards').call(view, entries);
  assert.equal(sup1, sup2);
  assert.equal(sup1.has(10), false);
  const entriesAfterUserTurn = [
    entry,
    {
      key: 11,
      kind: 'user' as const,
      text: 'Do something else',
      event: {
        sessionId: 'session-a',
        generation: 'gen-a',
        sequence: 11,
        at: '2026-12-02T00:01:00Z',
        type: 'command.submitted' as const,
        commandId: 'u-11',
        text: 'Do something else',
      },
    },
  ];
  const sup3 = Reflect.get(view, 'resolveSupersededCards').call(view, entriesAfterUserTurn);
  assert.notEqual(sup3, sup1);
  // A user turn (e.g. a worker's queued notification) leaves the open card answerable.
  assert.equal(sup3.has(10), false);
  const sup4 = Reflect.get(view, 'resolveSupersededCards').call(view, [
    ...entriesAfterUserTurn,
    { ...entry, key: 12, event: { ...entry.event, sequence: 12 } },
  ]);
  assert.equal(sup4.has(10), true);
  assert.equal(sup4.has(12), false);

  // 3. Dropping a card-originated queued command must NEVER overwrite the operator's composer draft.
  Reflect.set(view, 'draft', 'My active composer draft');
  Reflect.set(view, 'pendingCommands', [
    {
      sessionId: 'session-a',
      executionNodeId: 'local',
      generation: 'gen-a',
      commandId: 'cmd-card-1',
      text: 'Selection — Strategy\n- Pick: Canary',
      origin: 'card',
    },
  ]);
  Reflect.set(
    view,
    'cardReceipts',
    new Map([
      ['local:session-a:10:0', { phase: 'queued', commandId: 'cmd-card-1', summary: 'Canary' }],
    ]),
  );
  const { settlePendingCommands } =
    await import('./native-session-view/native-session-view-outbox.js');
  const dropped = {
    generation: 'gen-a',
    commandId: 'cmd-card-1',
    state: 'failed' as const,
    submitted: false,
    accepted: false,
    outcome: 'cancelled' as const,
  };
  const droppedPage = page(dropped, 'gen-a');
  settlePendingCommands(view, droppedPage, false);
  assert.equal(Reflect.get(view, 'draft'), 'My active composer draft');
  // And the queued card receipt is unlocked cleanly back to open!
  assert.equal(Reflect.get(view, 'cardReceipts').has('local:session-a:10:0'), false);

  // 4. Queued send result records queued phase, and session switch mid-flight never writes to another session.
  let resolveSend!: (value: unknown) => void;
  const inflightApi: NativeSessionApi = {
    async request<T>(): Promise<T> {
      return (await new Promise<unknown>((resolve) => {
        resolveSend = resolve;
      })) as T;
    },
  };
  view.api = inflightApi;
  const inflight = Reflect.get(view, 'handleInteractiveCardSubmit').call(
    view,
    'local:session-a:10:0',
    {
      card: firstCardSegment.card,
      replyText: 'Selection — Strategy\n- Pick: Canary',
      summary: 'Canary',
    },
  );
  // Switch session while request is in flight.
  Reflect.get(view, 'select').call(view, 'session-b', 'local');
  resolveSend({
    commandId: 'cmd-in-flight',
    queued: true,
    submitted: false,
    accepted: false,
    state: 'pending',
  });
  await inflight;
  assert.equal(Reflect.get(view, 'cardReceipts').size, 0);
});

test('interactive card receipts persist across navigation/reload and reconcile queued replies immediately', async () => {
  stored.clear();
  const sessionA = {
    id: 'session-persist',
    executionNodeId: 'local',
    generation: 'gen-p',
    runner: 'codex',
    state: 'running' as const,
    cwd: '/tmp/p',
    nativeSessionId: 'nat-p',
    ownerPrincipalId: 'owner',
    accountContextId: 'acct',
    hostPid: 1,
    executable: 'codex',
    version: '1',
    mode: 'default' as const,
    accountMode: 'native' as const,
    capabilities: {
      modes: ['default' as const],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };

  const view = new NativeSessionView();
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'selectedId', 'session-persist');
  Reflect.set(view, 'selectedNodeId', 'local');
  Reflect.set(view, 'session', sessionA);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'fixture', {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [] }),
    read: async () => ({
      session: sessionA,
      cursor: 2,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      events: [],
    }),
  });

  // Fast transcript event already landed before RPC resolved -> queued reply immediately reconciles to submitted!
  Reflect.set(view, 'transcript', {
    cursor: 2,
    events: [
      {
        sessionId: 'session-persist',
        generation: 'gen-p',
        sequence: 2,
        at: '2026-12-02T00:02:00Z',
        type: 'command.submitted',
        commandId: 'cmd-fast-1',
        text: 'Selection — Fast',
      },
    ],
  });
  const fastApi: NativeSessionApi = {
    async request<T>(): Promise<T> {
      return {
        commandId: 'cmd-fast-1',
        queued: true,
        submitted: false,
        accepted: false,
        state: 'pending',
      } as T;
    },
  };
  view.api = fastApi;

  const outcome = await Reflect.get(view, 'handleInteractiveCardSubmit').call(
    view,
    'local:session-persist:10:0',
    {
      card: {
        kind: 'choice',
        title: 'Fast',
        questions: [{ id: 'q', prompt: 'Q', options: [{ label: 'Yes' }] }],
      },
      replyText: 'Selection — Fast',
      summary: 'Yes',
    },
  );
  assert.deepEqual(outcome, { status: 'submitted' });
  assert.deepEqual(Reflect.get(view, 'cardReceipts').get('local:session-persist:10:0'), {
    phase: 'submitted',
    summary: 'Yes',
  });

  // Record a dispatched receipt and verify it survives session switch AND a fresh NativeSessionView mount.
  Reflect.get(view, 'recordCardReceipt').call(view, 'local:session-persist:11:0', {
    phase: 'dispatched',
    runId: 'run-4242',
    summary: 'farmslot-farm · review-pr',
  });
  Reflect.get(view, 'select').call(view, 'other-session', 'local');
  Reflect.get(view, 'select').call(view, 'session-persist', 'local');
  assert.deepEqual(Reflect.get(view, 'cardReceipts').get('local:session-persist:11:0'), {
    phase: 'dispatched',
    runId: 'run-4242',
    summary: 'farmslot-farm · review-pr',
  });

  // Fresh mount (page reload / navigate to #run/run-4242 and Back).
  const reloaded = new NativeSessionView();
  assert.deepEqual(Reflect.get(reloaded, 'cardReceipts').get('local:session-persist:11:0'), {
    phase: 'dispatched',
    runId: 'run-4242',
    summary: 'farmslot-farm · review-pr',
  });
  assert.deepEqual(Reflect.get(reloaded, 'cardReceipts').get('local:session-persist:10:0'), {
    phase: 'submitted',
    summary: 'Yes',
  });

  // Queued receipts also persist across navigation/reload and reconcile to submitted or unlock on cancel.
  Reflect.get(view, 'recordCardReceipt').call(view, 'local:session-persist:12:0', {
    phase: 'queued',
    commandId: 'cmd-q-persist',
    summary: 'Canary',
  });
  const afterReloadQueued = new NativeSessionView();
  assert.deepEqual(
    Reflect.get(afterReloadQueued, 'cardReceipts').get('local:session-persist:12:0'),
    {
      phase: 'queued',
      commandId: 'cmd-q-persist',
      summary: 'Canary',
    },
  );
  Reflect.set(afterReloadQueued, 'selectedNodeId', 'local');
  Reflect.set(afterReloadQueued, 'selectedId', 'session-persist');
  Reflect.set(afterReloadQueued, 'receipts', [
    {
      generation: 'gen-p',
      commandId: 'cmd-q-persist',
      state: 'failed',
      submitted: false,
      accepted: false,
      outcome: 'cancelled',
    },
  ]);
  Reflect.get(afterReloadQueued, 'reconcileQueuedCardReceipts').call(afterReloadQueued);
  assert.equal(
    Reflect.get(afterReloadQueued, 'cardReceipts').has('local:session-persist:12:0'),
    false,
  );
  // Cancelled queued receipt is also purged from localStorage so it doesn't return on reload.
  assert.equal(
    Reflect.get(new NativeSessionView(), 'cardReceipts').has('local:session-persist:12:0'),
    false,
  );
});

test('direct dispatch persists pending receipt before run.create, clears on gateway rejection, and locks uncertain on transport failure', async () => {
  stored.clear();
  const params = {
    flowType: 'review-pr' as const,
    project: 'farmslot-farm',
    ticketOrPr: 'deeeed/farmslot#2661',
    runner: 'codex',
    model: 'gpt-5.4',
    reviewWorkspaceTarget: { machine: 'macpro' },
  };
  try {
    // 1. Pending receipt is persisted BEFORE run.create resolves, blocks duplicate dispatch,
    //    and updates live when resolved.
    let resolveRunCreate!: (value: unknown) => void;
    let createCalls = 0;
    gatewayRequestMock = async (method) => {
      assert.equal(method, Methods.RUN_CREATE);
      createCalls += 1;
      return new Promise((resolve) => {
        resolveRunCreate = resolve;
      });
    };

    const view = new NativeSessionView();
    const cardKey = 'local:session-d:1:0';
    const inflight = Reflect.get(view, 'handleInteractiveCardDispatch').call(view, cardKey, params);

    // Immediately locked as `dispatching` in both current view and a remounted view.
    assert.equal(Reflect.get(view, 'cardReceipts').get(cardKey)?.phase, 'dispatching');
    const remounted = new NativeSessionView();
    assert.equal(Reflect.get(remounted, 'cardReceipts').get(cardKey)?.phase, 'dispatching');

    // A duplicate click while in flight must NOT issue a second `run.create`.
    const dup = await Reflect.get(remounted, 'handleInteractiveCardDispatch').call(
      remounted,
      cardKey,
      params,
    );
    assert.equal(createCalls, 1);
    assert.equal('status' in dup ? dup.status : undefined, 'uncertain');

    // When `run.create` resolves, receipt upgrades to `dispatched` in memory and storage.
    resolveRunCreate({ run: { id: 'run-777' } });
    const created = await inflight;
    assert.deepEqual(created, { runId: 'run-777' });
    assert.deepEqual(Reflect.get(new NativeSessionView(), 'cardReceipts').get(cardKey), {
      phase: 'dispatched',
      runId: 'run-777',
      summary: 'farmslot-farm · deeeed/farmslot#2661 · review-pr · codex / gpt-5.4',
    });

    // 2. Confirmed pre-admission error (INVALID_PARAMS) unlocks so operator can fix fields.
    const rejectedKey = 'local:session-d:2:0';
    gatewayRequestMock = async () => {
      const err = new Error('Unknown project farmslot-typo') as Error & { code: string };
      err.name = 'GatewayRequestError';
      err.code = 'INVALID_PARAMS';
      throw err;
    };
    await assert.rejects(
      Reflect.get(view, 'handleInteractiveCardDispatch').call(view, rejectedKey, params),
      /Unknown project/,
    );
    assert.equal(Reflect.get(view, 'cardReceipts').has(rejectedKey), false);
    assert.equal(Reflect.get(new NativeSessionView(), 'cardReceipts').has(rejectedKey), false);

    // 2b. Generic METHOD_ERROR / INTERNAL_ERROR can occur after run commit -> lock as `dispatch-uncertain`.
    const methodErrorKey = 'local:session-d:2b:0';
    gatewayRequestMock = async () => {
      const err = new Error('Backlog soft-link write failed') as Error & { code: string };
      err.name = 'GatewayRequestError';
      err.code = 'METHOD_ERROR';
      throw err;
    };
    const methodErrorOutcome = await Reflect.get(view, 'handleInteractiveCardDispatch').call(
      view,
      methodErrorKey,
      params,
    );
    assert.equal(
      'status' in methodErrorOutcome ? methodErrorOutcome.status : undefined,
      'uncertain',
    );
    assert.equal(
      Reflect.get(new NativeSessionView(), 'cardReceipts').get(methodErrorKey)?.phase,
      'dispatch-uncertain',
    );

    // 2c. Cross-tab persisted dispatch receipt blocks a duplicate run.create even before local map synced.
    const crossTabKey = 'local:session-d:2c:0';
    stored.set(
      'farmslot:interactive-card-receipts:v1',
      JSON.stringify([
        [
          crossTabKey,
          { phase: 'dispatched', runId: 'run-other-tab', summary: 'farmslot-farm · review-pr' },
        ],
      ]),
    );
    let crossTabCalls = 0;
    gatewayRequestMock = async () => {
      crossTabCalls += 1;
      return { run: { id: 'run-should-not-happen' } };
    };
    const crossTabResult = await Reflect.get(view, 'handleInteractiveCardDispatch').call(
      view,
      crossTabKey,
      params,
    );
    assert.equal(crossTabCalls, 0);
    assert.deepEqual(crossTabResult, { runId: 'run-other-tab' });

    // 3. Uncertain transport failure (timeout / WS disconnect) locks card into `dispatch-uncertain`.
    const uncertainKey = 'local:session-d:3:0';
    gatewayRequestMock = async () => {
      throw new GatewayRequestTimeoutError('Request run.create timed out after 15000ms');
    };
    const uncertainOutcome = await Reflect.get(view, 'handleInteractiveCardDispatch').call(
      view,
      uncertainKey,
      params,
    );
    assert.equal('status' in uncertainOutcome ? uncertainOutcome.status : undefined, 'uncertain');
    assert.equal(
      Reflect.get(new NativeSessionView(), 'cardReceipts').get(uncertainKey)?.phase,
      'dispatch-uncertain',
    );

    // 4. Stale `dispatching` left in localStorage after a simulated full reload upgrades to `dispatch-uncertain`.
    const reloadedKey = 'local:session-d:4:0';
    stored.set(
      'farmslot:interactive-card-receipts:v1',
      JSON.stringify([
        [reloadedKey, { phase: 'dispatching', summary: 'farmslot-farm · review-pr' }],
      ]),
    );
    assert.equal(
      Reflect.get(new NativeSessionView(), 'cardReceipts').get(reloadedKey)?.phase,
      'dispatch-uncertain',
    );

    // 5. Unresolved dispatch locks stay pinned out of 200-entry LRU eviction.
    const pinnedKey = 'local:session-d:pinned:0';
    stored.set(
      'farmslot:interactive-card-receipts:v1',
      JSON.stringify([
        [pinnedKey, { phase: 'dispatch-uncertain', summary: 'farmslot-farm · pinned' }],
      ]),
    );
    for (let i = 0; i < 205; i += 1) {
      Reflect.get(view, 'recordCardReceipt').call(view, `local:session-d:settled:${i}:0`, {
        phase: 'submitted',
        summary: `choice-${i}`,
      });
    }
    const afterEviction = Reflect.get(new NativeSessionView(), 'cardReceipts');
    assert.equal(afterEviction.get(pinnedKey)?.phase, 'dispatch-uncertain');
    assert.equal(afterEviction.has('local:session-d:settled:0:0'), false);
    assert.equal(afterEviction.has('local:session-d:settled:204:0'), true);

    // 6. If browser localStorage refuses the pre-dispatch lock, fail closed without calling run.create.
    const originalSetItem = globalThis.localStorage.setItem;
    let blockedCalls = 0;
    gatewayRequestMock = async () => {
      blockedCalls += 1;
      return { run: { id: 'run-blocked' } };
    };
    globalThis.localStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    try {
      await assert.rejects(
        Reflect.get(view, 'handleInteractiveCardDispatch').call(
          view,
          'local:session-d:storage-fail:0',
          params,
        ),
        /Browser storage is unavailable — cannot safely lock dispatch/,
      );
      assert.equal(blockedCalls, 0);
    } finally {
      globalThis.localStorage.setItem = originalSetItem;
    }
  } finally {
    gatewayRequestMock = undefined;
  }
});

test('compact tiles omit Implement/Resume to prevent target drift, share Co-Pilot draft/lock storage, and offer Close workspace', async (t) => {
  atNativeRoute(t);
  stored.clear();
  const planSession: NativeSessionInfo = {
    id: 'sess-compact-plan',
    executionNodeId: 'local',
    runner: 'codex',
    model: 'gpt-5.4',
    mode: 'plan',
    cwd: '/Users/me/farmslot',
    state: 'idle',
    generation: 'gen-1',
    version: '1.0.0',
    hostPid: 1234,
    executable: '/usr/local/bin/codex',
    accountMode: 'native',
    nativeSessionId: 'native-plan',
    accountContextId: 'acct-1',
    ownerPrincipalId: 'principal-1',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      resume: true,
      steer: false,
      interrupt: true,
    },
  };
  const planEvents: NativeSessionEvent[] = [
    {
      sessionId: planSession.id,
      generation: 'gen-1',
      sequence: 1,
      at: '2026-12-02T00:00:00Z',
      type: 'plan.updated',
      plan: { kind: 'proposal', text: '1. Fix all review findings' },
    },
    {
      sessionId: planSession.id,
      generation: 'gen-1',
      sequence: 2,
      at: '2026-12-02T00:00:01Z',
      type: 'turn.completed',
    },
  ];

  // 1. Compact tile omits Implement on proposed plans and blocks direct implement() calls.
  let createCalls = 0;
  const compactView = new NativeSessionView();
  compactView.compact = true;
  compactView.fixture = {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [] }),
    read: async () => ({}) as NativeSessionReadResult,
  };
  compactView.api = {
    async request<T>(): Promise<T> {
      createCalls += 1;
      return {} as T;
    },
  };
  Reflect.set(compactView, 'connected', true);
  Reflect.set(compactView, 'caughtUp', true);
  Reflect.set(compactView, 'selectedId', planSession.id);
  Reflect.set(compactView, 'selectedNodeId', 'local');
  Reflect.set(compactView, 'session', planSession);
  Reflect.set(compactView, 'historyObservation', {
    status: 'ready',
    data: {
      session: planSession,
      events: planEvents,
      cursor: 2,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    },
  });
  Reflect.set(compactView, 'transcript', { events: planEvents, cursor: 2 });
  compactView.render();
  assert.equal(Reflect.get(compactView, 'implementKey'), undefined);
  const planEntry = Reflect.get(compactView, 'timeline').call(compactView)[0];
  const compactPlanMarkup = litText(
    Reflect.get(compactView, 'renderPlan').call(compactView, planEntry, true),
  );
  assert.doesNotMatch(compactPlanMarkup, /data-testid="native-plan-implement"/);
  assert.match(compactPlanMarkup, /data-testid="native-plan-open-full-hint"/);
  assert.match(compactPlanMarkup, /Open full to implement this plan\./);

  // Full view on the exact same session computes implementKey and renders Implement.
  compactView.compact = false;
  compactView.render();
  assert.equal(Reflect.get(compactView, 'implementKey'), planEntry.key);
  const fullPlanMarkup = litText(
    Reflect.get(compactView, 'renderPlan').call(compactView, planEntry, true),
  );
  assert.match(fullPlanMarkup, /data-testid="native-plan-implement"/);
  compactView.compact = true;

  await Reflect.get(compactView, 'implement').call(compactView, '1. Fix all review findings');
  assert.equal(createCalls, 0);

  // 2. Compact tile with workspace open renders a Close workspace button and isolates workspace URL sync.
  Reflect.set(compactView, 'workspace', true);
  const workspaceMarkup = litText(compactView.render());
  assert.match(workspaceMarkup, /data-testid="native-compact-workspace-close"/);
  assert.match(workspaceMarkup, /Close workspace/);
  assert.match(workspaceMarkup, /<native-workspace[\s\S]*disableUrlSync/);
  // Inside an IDE that has the files, nothing brings the chat's own Workspace up.
  compactView.externalWorkspace = true;
  const embeddedMarkup = litText(compactView.render());
  assert.doesNotMatch(embeddedMarkup, /<native-workspace\b|native-compact-workspace-close/);
  compactView.externalWorkspace = false;

  // 3. Session-scoped draft & delivery lock keys stay stable across fixedTarget transitions (before & after copilot.status loads).
  const fullCopilot = new NativeSessionView();
  fullCopilot.fixedTarget = true;
  Reflect.set(fullCopilot, 'storageScope', 'ws-shared');
  Reflect.set(fullCopilot, 'selectedId', 'copilot-sess-1');
  Reflect.set(fullCopilot, 'selectedNodeId', 'local');

  const compactCopilot = new NativeSessionView();
  compactCopilot.compact = true;
  compactCopilot.fixedTarget = false;
  Reflect.set(compactCopilot, 'storageScope', 'ws-shared');
  Reflect.set(compactCopilot, 'selectedId', 'copilot-sess-1');
  Reflect.set(compactCopilot, 'selectedNodeId', 'local');

  const fullDraftKey = Reflect.get(fullCopilot, 'sessionKey').call(
    fullCopilot,
    'draft:copilot-sess-1',
  );
  const preStatusDraftKey = Reflect.get(compactCopilot, 'sessionKey').call(
    compactCopilot,
    'draft:copilot-sess-1',
  );
  assert.equal(fullDraftKey, 'farmslot-native:ws-shared:draft:copilot-sess-1');
  assert.equal(preStatusDraftKey, fullDraftKey);

  const lockPayload = JSON.stringify({
    sessionId: 'copilot-sess-1',
    executionNodeId: 'local',
    generation: 'gen-1',
    commandId: 'cmd-shared-1',
    text: 'Check status',
  });
  stored.set(fullDraftKey, 'Draft typed in full Co-Pilot');
  stored.set('farmslot-native:ws-shared:command:copilot-sess-1', lockPayload);
  // Load before copilot.status arrives (fixedTarget === false), then transition to fixedTarget === true.
  Reflect.get(compactCopilot, 'loadLocal').call(compactCopilot);
  assert.equal(Reflect.get(compactCopilot, 'draft'), 'Draft typed in full Co-Pilot');
  assert.equal(Reflect.get(compactCopilot, 'pendingCommands')[0]?.commandId, 'cmd-shared-1');

  compactCopilot.fixedTarget = true;
  const postStatusCommandKey = Reflect.get(compactCopilot, 'sessionKey').call(
    compactCopilot,
    'command:copilot-sess-1',
  );
  assert.equal(postStatusCommandKey, 'farmslot-native:ws-shared:command:copilot-sess-1');
  Reflect.get(compactCopilot, 'loadLocal').call(compactCopilot);
  assert.equal(Reflect.get(compactCopilot, 'pendingCommands')[0]?.commandId, 'cmd-shared-1');
});

test('NativeSessionView renders mid-turn Queue/Steer/Stop parity, queued strip, and live context meter actions', async () => {
  const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const view = new NativeSessionView();
  view.api = {
    async request<T>(method: string, params?: unknown): Promise<T> {
      sentRequests.push({ method, params: (params ?? {}) as Record<string, unknown> });
      return { commandId: 'c-1', submitted: true, accepted: true, state: 'accepted' } as T;
    },
  };
  const session: NativeSessionInfo = {
    id: 'sess-phase2',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    model: 'sonnet',
    nativeSessionId: 'native-phase2',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/dev/farmslot',
    executable: '/bin/claude',
    version: '1',
    mode: 'default',
    approvalMode: 'bypass',
    accountMode: 'native',
    state: 'running',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
      steer: true,
      cancelQueued: true,
    },
  };
  const catalogFixture = {
    executionNodes: [{ executionNodeId: 'local', label: 'Local', homeDirectory: '/Users/arthur' }],
    runners: [
      {
        runner: 'claude',
        models: ['sonnet', 'opus'],
        defaultModel: 'sonnet',
        modes: ['default' as const, 'plan' as const],
      },
    ],
    contexts: [{ cwd: '/dev/farmslot', label: 'farmslot', executionNodeId: 'local' }],
  };
  Reflect.set(view, 'fixture', {
    catalog: async () => catalogFixture,
    list: async () => ({ sessions: [session] }),
    read: async () => ({
      session,
      cursor: 2,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      events: [],
    }),
  });
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'selectedId', session.id);
  Reflect.set(view, 'selectedNodeId', session.executionNodeId);
  Reflect.set(view, 'session', session);
  Reflect.set(view, 'catalog', catalogFixture);
  Reflect.set(view, 'approvalMode', 'bypass');

  // 1. Active turn with empty draft: Stop only, no Send/Steer clutter.
  Reflect.set(view, 'draft', '');
  const runningEmpty = litText(view.render());
  assert.match(runningEmpty, /data-testid="native-stop"/);
  assert.match(runningEmpty, />Stop</);
  assert.doesNotMatch(runningEmpty, /data-testid="native-send"|data-testid="native-steer"/);

  // 2. Active turn with draft + steer capability: primary Steer + secondary Queue + icon-only Stop.
  Reflect.set(view, 'draft', 'Check edge cases too');
  const runningDraft = litText(view.render());
  assert.match(runningDraft, /data-testid="native-steer"/);
  assert.match(runningDraft, /Steer/);
  assert.match(runningDraft, /data-testid="native-send"/);
  assert.match(runningDraft, /Queue/);
  assert.match(runningDraft, /data-testid="native-stop"/);
  assert.doesNotMatch(runningDraft, />Stop</);

  // 3. Queued follow-up strip shows local queued command cleanly.
  Reflect.set(view, 'pendingCommands', [
    {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      generation: session.generation,
      commandId: 'cmd-q-1',
      text: 'Then run yarn lint',
    },
  ]);
  Reflect.set(view, 'receipts', [
    {
      generation: session.generation,
      commandId: 'cmd-q-1',
      state: 'pending',
      submitted: false,
      accepted: false,
      queued: true,
    },
  ]);
  const withQueued = litText(view.render());
  assert.match(withQueued, /data-testid="native-queued-strip"/);
  assert.match(withQueued, /Then run yarn lint/);
  assert.match(withQueued, /data-testid="native-queued-edit"/);

  // 4. Context fill meter pill & popover appear when real usage exists and dispatch Compact + New session here.
  Reflect.set(view, 'pendingCommands', []);
  Reflect.set(view, 'receipts', []);
  Reflect.set(view, 'transcript', {
    cursor: 2,
    events: [
      {
        sessionId: session.id,
        sequence: 2,
        generation: session.generation,
        at: '2026-12-03T00:00:02.000Z',
        type: 'turn.usage',
        usage: {
          context: { used: 84_000, size: 200_000 },
          inputTokens: 80_000,
          outputTokens: 4_000,
        },
      },
    ],
  });
  Reflect.set(view, 'contextPopoverOpen', true);
  const withContext = litText(view.render());
  assert.match(withContext, /data-testid="native-context-meter-toggle"/);
  assert.match(withContext, /data-testid="native-context-meter-popover"/);
  assert.match(withContext, /84k \/ 200k · 42%/);
  assert.match(withContext, /data-testid="native-context-compact"/);
  assert.match(withContext, /data-testid="native-context-new-session"/);

  // Clicking Compact sends the /compact prompt without clobbering existing draft.
  await Reflect.get(view, 'dispatchCompact').call(view);
  assert.equal(Reflect.get(view, 'contextPopoverOpen'), false);
  assert.equal(Reflect.get(view, 'draft'), 'Check edge cases too');
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0]?.method, Methods.NATIVE_SESSION_SEND);
  assert.match(String(sentRequests[0]?.params.text), /Summarize our conversation/);

  // New session here switches to launch form prefilled with cwd + runner + model and resets approvalMode to bypass.
  Reflect.get(view, 'startNewSessionHere').call(view, session);
  assert.equal(Reflect.get(view, 'creating'), true);
  assert.equal(Reflect.get(view, 'cwd'), '/dev/farmslot');
  assert.equal(Reflect.get(view, 'executionNodeId'), 'local');
  assert.equal(Reflect.get(view, 'runner'), 'claude');
  assert.equal(Reflect.get(view, 'model'), 'sonnet');
  assert.equal(Reflect.get(view, 'approvalMode'), 'bypass');
});

/** The page address, for a view whose Workspace opens or closes. */
function atNativeRoute(t: TestContext): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { hash: '#native' } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'location', previous);
    else Reflect.deleteProperty(globalThis, 'location');
  });
}

test('Cmd+Shift+D toggles Workspace only on active visible non-compact NativeSessionView and stops propagation', (t) => {
  atNativeRoute(t);
  const session: NativeSessionInfo = {
    id: 'drawer-session-1',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'native-drawer-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/dev/farmslot',
    executable: '/usr/local/bin/codex',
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

  function makeView(compact: boolean, visible: boolean) {
    const view = new NativeSessionView();
    Object.assign(view, {
      compact,
      connected: true,
      selectedId: session.id,
      selectedNodeId: session.executionNodeId,
      session,
      sessions: [session],
      workspace: false,
      hidden: !visible,
    });
    Object.defineProperty(view, 'isConnected', { value: true, configurable: true });
    Object.defineProperty(view, 'offsetParent', {
      value: visible ? {} : null,
      configurable: true,
    });
    Object.defineProperty(view, 'workspaceAllowed', { value: true, configurable: true });
    return view;
  }

  function makeShortcutEvent() {
    let defaultPrevented = false;
    let stoppedImmediate = false;
    return {
      composedPath: () => [],
      key: 'D',
      // Cmd on a Mac, Ctrl elsewhere: the platform's own Workspace-beside-chat chord.
      metaKey: APPLE_PLATFORM,
      shiftKey: true,
      altKey: false,
      ctrlKey: !APPLE_PLATFORM,
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopImmediatePropagation() {
        stoppedImmediate = true;
      },
      get stoppedImmediate() {
        return stoppedImmediate;
      },
    };
  }

  // Compact view ignores Cmd+Shift+D
  const compactView = makeView(true, true);
  const compactEvt = makeShortcutEvent();
  Reflect.get(compactView, 'onWindowKeyDown').call(compactView, compactEvt);
  assert.equal(Reflect.get(compactView, 'workspace'), false);
  assert.equal(compactEvt.defaultPrevented, false);

  // Hidden view ignores Cmd+Shift+D
  const hiddenView = makeView(false, false);
  const hiddenEvt = makeShortcutEvent();
  Reflect.get(hiddenView, 'onWindowKeyDown').call(hiddenView, hiddenEvt);
  assert.equal(Reflect.get(hiddenView, 'workspace'), false);
  assert.equal(hiddenEvt.defaultPrevented, false);

  // Active visible non-compact view handles it, prevents default, and stops immediate propagation
  const activeView = makeView(false, true);
  const secondView = makeView(false, true);
  const activeEvt = makeShortcutEvent();
  Reflect.get(activeView, 'onWindowKeyDown').call(activeView, activeEvt);
  assert.equal(Reflect.get(activeView, 'workspace'), true);
  assert.equal(activeEvt.defaultPrevented, true);
  assert.equal(activeEvt.stoppedImmediate, true);

  // Already-prevented event is ignored by any subsequent view
  Reflect.get(secondView, 'onWindowKeyDown').call(secondView, activeEvt);
  assert.equal(Reflect.get(secondView, 'workspace'), false);

  // Visible compact worker (Slot View) still handles Cmd+Shift+D
  const compactWorkerView = makeView(true, true);
  compactWorkerView.worker = {
    runId: 'run-shortcut-1',
    contextId: 'ctx-1',
    label: 'Bugfix',
    readOnly: false,
    binding: {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      ownerPrincipalId: 'owner',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      generation: 'gen-1',
      acceptedAt: '2026-12-07T00:00:00Z',
    },
  };
  const compactWorkerEvt = makeShortcutEvent();
  Reflect.get(compactWorkerView, 'onWindowKeyDown').call(compactWorkerView, compactWorkerEvt);
  assert.equal(Reflect.get(compactWorkerView, 'workspace'), true);
  assert.equal(compactWorkerEvt.defaultPrevented, true);
});

test('NativeSessionView binds isolated liveness pill from transcript + lastEventAt and pill manages its own 10s timer', async (t) => {
  const baseMs = Date.parse('2026-12-06T20:00:00.000Z');
  let fakeNow = baseMs + 12_000;
  t.mock.method(Date, 'now', () => fakeNow);

  const session: NativeSessionInfo = {
    id: 'liveness-session-1',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'native-liveness-1',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'local',
    accountContextId: 'acct-1',
    cwd: '/dev/farmslot',
    executable: '/usr/local/bin/claude',
    version: '1.0.0',
    model: 'sonnet',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    state: 'running',
  };

  const view = new NativeSessionView();
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'selectedId', session.id);
  Reflect.set(view, 'selectedNodeId', session.executionNodeId);
  Reflect.set(view, 'session', session);
  Reflect.set(view, 'sessions', [session]);
  Reflect.set(view, 'transcript', {
    cursor: 1,
    events: [
      {
        sessionId: session.id,
        sequence: 1,
        generation: session.generation,
        at: new Date(baseMs).toISOString(),
        type: 'text.delta',
        text: 'Checking build',
      },
    ],
  });

  const { NativeSessionLivenessPillView } = await import('./native-session-liveness-ui.js');
  const pill = new NativeSessionLivenessPillView();

  const initialRender = view.render();
  assert.match(litText(initialRender), /<native-session-liveness-pill/);
  const initialSummary = litBinding(initialRender, '.summary=');
  pill.sessionState = session.state;
  pill.summary = initialSummary as typeof pill.summary;
  pill.active = true;
  Reflect.set(pill, 'now', fakeNow);
  const liveMarkup = litText(pill.render());
  assert.match(liveMarkup, /data-testid="native-session-liveness"/);
  assert.match(liveMarkup, /data-tone=live/);
  assert.match(liveMarkup, /Live · 12s ago/);

  // Merged streaming delta advances historyObservation.data.lastEventAt past the first chunk's at.
  fakeNow = baseMs + 5 * 60_000 + 5_000;
  Reflect.set(view, 'historyObservation', {
    status: 'ready',
    data: {
      session,
      events: Reflect.get(view, 'transcript').events,
      cursor: 1,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      historyBefore: 0,
      truncated: false,
      retainedBytes: 128,
      historyRead: { pageReadCount: 0, pageAfters: [] },
      lastEventAt: new Date(baseMs + 5 * 60_000).toISOString(),
    },
  });
  const streamedSummary = litBinding(view.render(), '.summary=');
  pill.summary = streamedSummary as typeof pill.summary;
  Reflect.set(pill, 'now', fakeNow);
  const streamedMarkup = litText(pill.render());
  assert.match(streamedMarkup, /data-tone=live/);
  assert.match(streamedMarkup, /Live · just now/);
  assert.match(streamedMarkup, /title=Last event: text\.delta just now/);

  fakeNow = baseMs + 17 * 60_000;
  Reflect.set(pill, 'now', fakeNow);
  const staleMarkup = litText(pill.render());
  assert.match(staleMarkup, /data-tone=stale/);
  assert.match(staleMarkup, /Stale\? · 12m ago/);

  // Offline or reconnecting before catch-up hides the liveness pill.
  Reflect.set(view, 'caughtUp', false);
  assert.doesNotMatch(litText(view.render()), /<native-session-liveness-pill/);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'connected', false);
  assert.doesNotMatch(litText(view.render()), /<native-session-liveness-pill/);

  // Isolated 10s timer lifecycle lives on <native-session-liveness-pill>, never on NativeSessionView.
  let intervalCallback: (() => void) | undefined;
  let clearedCount = 0;
  const fakeHandle = setTimeout(() => {}, 0);
  clearTimeout(fakeHandle);
  t.mock.method(globalThis, 'setInterval', (cb: () => void, ms?: number) => {
    assert.equal(ms, 10_000);
    intervalCallback = cb;
    return fakeHandle;
  });
  t.mock.method(globalThis, 'clearInterval', (handle?: ReturnType<typeof setInterval>) => {
    if (handle === fakeHandle) clearedCount += 1;
  });

  // Not mounted yet -> no interval.
  pill.syncTimer();
  assert.equal(Reflect.get(pill, 'timer'), undefined);

  // Mounted & active with summary -> starts 10s interval and updates pill's local clock.
  Object.defineProperty(pill, 'isConnected', { configurable: true, value: true });
  pill.syncTimer();
  assert.equal(Reflect.get(pill, 'timer'), fakeHandle);
  fakeNow = baseMs + 18 * 60_000;
  intervalCallback?.();
  assert.equal(Reflect.get(pill, 'now'), fakeNow);

  // Deactivating cleans up the interval.
  pill.active = false;
  pill.syncTimer();
  assert.equal(Reflect.get(pill, 'timer'), undefined);
  assert.equal(clearedCount, 1);
});

test('NativeSessionView renders pinned opening prompt, triggers legacy fallback, and shows optional instructions disclosure', async () => {
  const session = {
    id: 'session-origin',
    executionNodeId: 'local',
    generation: 'gen-origin',
    runner: 'codex',
    state: 'running' as const,
    cwd: '/tmp/origin',
    nativeSessionId: 'nat-origin',
    ownerPrincipalId: 'owner',
    accountContextId: 'acct',
    hostPid: 1,
    executable: 'codex',
    version: '1',
    mode: 'default' as const,
    accountMode: 'native' as const,
    instructions: {
      sources: ['AGENTS.md', 'CLAUDE.md'],
      sourceTargets: { 'AGENTS.md': 'docs/agents.md' },
      systemPrompt: 'Follow repository guidelines.',
    },
    capabilities: {
      modes: ['default' as const],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  let listener:
    | ((state: import('@farmslot/protocol/client-cache').NativeConversationState) => void)
    | undefined;
  let fallbackCalls = 0;
  const view = new NativeSessionView();
  Object.defineProperty(view, 'isConnected', { configurable: true, value: true });
  Object.defineProperty(view, 'renderRoot', {
    configurable: true,
    value: { querySelector: () => null },
  });
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'selectedId', session.id);
  Reflect.set(view, 'selectedNodeId', session.executionNodeId);
  const fixture: NativeSessionFixture = {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [session] }),
    read: async () => ({
      session,
      events: [],
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    }),
    conversations: {
      observe(_target, cb) {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      read: () => ({ status: 'loading' as const }),
      retry() {},
      readSessionFromHost: async () => session,
      resolveOpeningPrompt: async () => {
        fallbackCalls += 1;
        return {
          commandId: 'cmd-first',
          sequence: 2,
          text: 'Investigate slow query from older gateway',
          at: '2026-12-07T00:00:00Z',
        };
      },
    },
  };
  Reflect.set(view, 'fixture', fixture);

  view.observeHistory();
  assert.ok(listener);

  // Older gateway emits evicted window without openingPrompt -> view triggers lazy fallback.
  const evictedSnapshot = {
    session,
    events: [
      {
        sessionId: session.id,
        generation: session.generation,
        sequence: 420,
        at: '2026-12-07T00:05:00Z',
        type: 'text.delta' as const,
        commandId: 'cmd-first',
        text: 'Done investigating.',
      },
    ],
    cursor: 420,
    hasMore: false,
    commands: [],
    pendingRequests: [],
    historyBefore: 20,
    truncated: true,
    retainedBytes: 128,
    historyRead: { pageReadCount: 0, pageAfters: [] },
  };
  listener({ status: 'ready', data: evictedSnapshot });
  assert.equal(fallbackCalls, 1);

  // Once resolved into snapshot, timeline renders opening prompt banner and identity bar shows instructions pill.
  listener({
    status: 'ready',
    data: {
      ...evictedSnapshot,
      openingPrompt: {
        commandId: 'cmd-first',
        sequence: 2,
        text: 'Investigate slow query from older gateway',
        at: '2026-12-07T00:00:00Z',
      },
    },
  });
  const rendered = litText(view.render());
  assert.match(rendered, /data-testid="native-opening-prompt"/);
  assert.match(rendered, /Started with/);
  assert.match(rendered, /Investigate slow query from older gateway/);
  assert.match(rendered, /data-testid="native-session-instructions"/);
  assert.match(rendered, /Instructions \(2\)/);
  assert.equal(fallbackCalls, 1, 'must not trigger fallback once openingPrompt is present');

  // A chip opens the file behind it, a symlink its target; another session closes the preview.
  const preview = () => litBinding(view.render(), /<native-instruction-preview\s+\.file=$/);
  view.instructionsOpen = true;
  assert.equal(preview(), undefined);
  litButtonClick(view.render(), 'native-session-instruction-file')?.();
  assert.equal(preview(), 'AGENTS.md');
  assert.equal(litBinding(view.render(), /\s\.path=$/), 'docs/agents.md');
  Object.defineProperty(view, 'workspaceAllowed', { value: false, configurable: true });
  assert.equal(preview(), undefined, 'no file access, no preview');
  Object.defineProperty(view, 'workspaceAllowed', { value: true });
  assert.equal(preview(), 'AGENTS.md');
  view.select('another-session');
  assert.equal(view.instructionFile, '');
});

test('compact embedded worker layout hides duplicate run/identity bars, keeps Saved journal and Session details in compact bar, and slims composer', async () => {
  const session: NativeSessionInfo = {
    id: 'worker-compact-sess',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'pi',
    model: 'deepseek-v4',
    nativeSessionId: 'native-worker-compact-1',
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    accountContextId: 'acct-1',
    cwd: '/tmp/workspace/repo',
    executable: '/usr/local/bin/pi',
    version: '2.0',
    mode: 'default',
    accountMode: 'native',
    state: 'running',
    instructions: {
      sources: ['AGENTS.md'],
      systemPrompt: 'Keep changes minimal.',
    },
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
  const view = new NativeSessionView();
  view.compact = true;
  view.worker = {
    runId: 'run-embed-1',
    contextId: 'ctx-1',
    label: 'Bugfix',
    readOnly: false,
    binding: {
      sessionId: session.id,
      executionNodeId: session.executionNodeId,
      ownerPrincipalId: 'owner',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
      generation: 'gen-1',
      acceptedAt: '2026-12-07T00:00:00Z',
    },
  };
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'selectedId', session.id);
  Reflect.set(view, 'selectedNodeId', session.executionNodeId);
  Reflect.set(view, 'session', session);
  Reflect.set(view, 'linkedRun', {
    id: 'run-embed-1',
    status: 'fixing',
    ticketOrPr: 'ISSUE-42',
    steps: [{ name: 'review', status: 'running' }],
    decisions: [],
    metrics: { nudgeCount: 0 },
  });
  Reflect.set(view, 'historyObservation', {
    status: 'ready',
    observedAt: Date.now(),
    data: {
      session,
      events: [],
      cursor: 50,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      historyBefore: 20,
      omissions: [{ anchorSequence: 25, after: 26, through: 30 }],
      truncated: true,
      retainedBytes: 128,
      historyRead: { pageReadCount: 0, pageAfters: [] },
    },
  });
  Object.defineProperty(view, 'workspaceAllowed', { value: true, configurable: true });

  const markup = litText(view.render());
  assert.match(markup, /data-testid="native-compact-worker-bar"/);
  assert.match(markup, /data-testid="native-load-omitted"/);
  assert.match(markup, /Load full output/);
  assert.match(markup, /<dialog[^>]*data-testid="native-session-details"/);
  for (const label of ['Input', 'Cache Read', 'Cache Write', 'Output', 'Reasoning', 'Turns']) {
    assert.ok(markup.includes(`<dt>${label}</dt>`), `missing ${label}`);
  }
  assert.match(markup, /data-testid="native-session-details-toggle"/);
  assert.match(markup, /data-testid="native-session-details-popover"/);
  assert.match(markup, /\/tmp\/workspace\/repo/);
  assert.match(markup, /data-testid="native-session-instructions"/);
  assert.doesNotMatch(markup, /native-run-progress-strip/);
  assert.doesNotMatch(markup, /<div class="identity">/);
  assert.doesNotMatch(markup, /<div class="native-history-notice"/);
  assert.match(markup, /class=sr-only>Message</);

  // Connecting a compact worker must still select worker.binding.sessionId rather than empty initialSessionId.
  const connectView = new NativeSessionView();
  connectView.compact = true;
  connectView.worker = view.worker;
  connectView.fixture = {
    catalog: async () => ({ runners: [], workspaces: [], profiles: [], contexts: [] }),
    list: async () => ({ sessions: [session] }),
    read: async () => ({
      session,
      events: [],
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    }),
  };
  await Reflect.get(connectView, 'connect').call(connectView);
  assert.equal(Reflect.get(connectView, 'selectedId'), session.id);
  assert.equal(Reflect.get(connectView, 'selectedNodeId'), session.executionNodeId);
});

test('handleOpenFile routes out-of-workspace links to native-workspace.openExternalPath', async () => {
  const { handleOpenFile } =
    await import('./native-session-view/native-session-view-launch-effects.js');
  const openedInternal: Array<[string, number]> = [];
  const openedExternal: Array<[string, number]> = [];
  const fakeWorkspace = {
    openPath: (filePath: string, line: number) => openedInternal.push([filePath, line]),
    openExternalPath: (filePath: string, line: number) => openedExternal.push([filePath, line]),
  };
  const host = {
    session: { cwd: '/Users/dev/project-a' },
    workspaceAllowed: true,
    workspace: false,
    workbench: {
      open: () => (host.workspace = true),
      has: () => false,
      isShown: () => host.workspace,
      isOpen: false,
    },
    fileLines: new Map(),
    error: '',
    updateComplete: Promise.resolve(true),
    renderRoot: {
      querySelector: (selector: string) => (selector === 'native-workspace' ? fakeWorkspace : null),
    },
  };

  // Out-of-workspace absolute path opens drawer and delegates to openExternalPath.
  handleOpenFile(
    host as unknown as Parameters<typeof handleOpenFile>[0],
    new CustomEvent('chat-open-file', {
      detail: { path: '/Users/dev/project-b/temp/trace.json', line: 17 },
    }),
  );
  await host.updateComplete;
  assert.equal(host.workspace, true);
  assert.equal(host.error, '');
  assert.deepEqual(openedExternal, [['/Users/dev/project-b/temp/trace.json', 17]]);
  assert.deepEqual(openedInternal, []);

  // Out-of-workspace home-relative path preserves ~/... for gateway expansion on execution node.
  handleOpenFile(
    host as unknown as Parameters<typeof handleOpenFile>[0],
    new CustomEvent('chat-open-file', {
      detail: { path: '~/logs/run.log', line: 5 },
    }),
  );
  await host.updateComplete;
  assert.deepEqual(openedExternal, [
    ['/Users/dev/project-b/temp/trace.json', 17],
    ['~/logs/run.log', 5],
  ]);

  // In-workspace path continues to use openPath with relative path.
  handleOpenFile(
    host as unknown as Parameters<typeof handleOpenFile>[0],
    new CustomEvent('chat-open-file', {
      detail: { path: '/Users/dev/project-a/src/index.ts', line: 9 },
    }),
  );
  await host.updateComplete;
  assert.deepEqual(openedInternal, [['src/index.ts', 9]]);
});

test('NativeSessionView renders the compaction divider and loads older history near the top without moving the reader', async () => {
  const session: NativeSessionInfo = {
    id: 'sess-inline-hist',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'native-hist',
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'acct',
    cwd: '/repo',
    executable: 'codex',
    version: '1.0.0',
    model: 'gpt-5.4',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
  };
  const liveEvents: NativeSessionEvent[] = [
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 401,
      at: '2026-12-08T00:05:00.000Z',
      type: 'command.submitted',
      commandId: 'c-401',
      text: 'Recent turn prompt',
    },
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 402,
      at: '2026-12-08T00:05:01.000Z',
      type: 'context.compacted',
      commandId: 'c-401',
      compaction: {
        trigger: 'auto',
        boundaryId: 'b-auto-1',
        preTokens: 148_000,
        postTokens: 32_000,
      },
    },
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 403,
      at: '2026-12-08T00:05:02.000Z',
      type: 'text.delta',
      commandId: 'c-401',
      text: 'Recent assistant reply',
    },
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 404,
      at: '2026-12-08T00:05:03.000Z',
      type: 'turn.completed',
      commandId: 'c-401',
      status: 'completed',
    },
  ];
  const earlierEvents: NativeSessionEvent[] = [
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 201,
      at: '2026-12-08T00:02:00.000Z',
      type: 'command.submitted',
      commandId: 'c-201',
      text: 'Earlier turn prompt',
    },
    {
      sessionId: session.id,
      generation: session.generation,
      sequence: 202,
      at: '2026-12-08T00:02:02.000Z',
      type: 'text.delta',
      commandId: 'c-201',
      text: 'Earlier assistant reply',
    },
  ];

  let listener: ((state: NativeConversationState) => void) | undefined;
  const loadEarlierCalls: Array<{ sessionId: string; limit?: number }> = [];
  const loadFromStartCalls: string[] = [];

  const initialState: NativeConversationState = {
    status: 'ready',
    observedAt: Date.now(),
    earliestLoadedSequence: 401,
    data: {
      session,
      events: liveEvents,
      cursor: 404,
      hasMore: false,
      commands: [],
      pendingRequests: [],
      historyBefore: 400,
      truncated: true,
      retainedBytes: 512,
      historyRead: { pageReadCount: 0, pageAfters: [] },
      analytics: {
        sessionId: session.id,
        lastSequence: 404,
        turnsWithUsage: 0,
        totalTurns: 50,
        totalUserMessages: 50,
        totalAssistantMessages: 50,
        compactionCount: 2,
        compactionTokensReclaimed: 232_000,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        subagentCount: 0,
      },
    },
  };

  const view = new NativeSessionView();
  view.connected = true;
  view.selectedId = session.id;
  view.selectedNodeId = 'local';
  Object.defineProperty(view, 'isConnected', { value: true, configurable: true });
  let rowTop = 0;
  const firstRow = {
    dataset: { sequence: '401' },
    getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 60, height: 60 }),
  };
  const fakeTimelineEl = {
    scrollTop: 120,
    clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [firstRow],
    querySelector: () => firstRow,
  };
  Object.defineProperty(view, 'renderRoot', {
    value: {
      querySelector: (selector: string) => (selector === '.timeline' ? fakeTimelineEl : null),
      querySelectorAll: () => [],
    },
    configurable: true,
  });
  let resolveUpdate: (() => void) | undefined;
  Object.defineProperty(view, 'updateComplete', {
    get: () =>
      new Promise<boolean>((resolve) => {
        resolveUpdate = () => resolve(true);
      }),
    configurable: true,
  });
  view.fixture = {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [session] }),
    read: async () => ({
      session,
      events: liveEvents,
      cursor: 404,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    }),
    conversations: {
      observe(_target, cb) {
        listener = cb;
        cb(initialState);
        return () => {
          listener = undefined;
        };
      },
      read: () => initialState,
      retry: () => {},
      readSessionFromHost: async () => session,
      loadEarlier: async (target, limit) => {
        loadEarlierCalls.push({ sessionId: target.sessionId, limit });
        listener?.({
          ...initialState,
          prependedEvents: earlierEvents,
          earliestLoadedSequence: 201,
          loadingEarlier: false,
        });
      },
      loadFromStart: async (target) => {
        loadFromStartCalls.push(target.sessionId);
      },
    },
  };

  view.observeHistory();
  const fullMarkup = litText(view.render());

  // Inline compaction divider renders with normalized label on timeline entries.
  const compactionEntry = view.timeline().find((entry) => entry.kind === 'compaction');
  assert.ok(compactionEntry, 'expected compaction timeline entry');
  const compactionMarkup = litText(view.renderEntry(compactionEntry, session));
  assert.match(compactionMarkup, /data-testid="native-compaction-divider"/);
  assert.match(compactionMarkup, /Context compacted \(auto\) · 148k → 32k tokens/);

  // Older history is not loaded yet, and nothing asks the reader to load it by hand.
  assert.match(fullMarkup, /data-testid="native-history-loading"/);
  assert.doesNotMatch(fullMarkup, /native-load-earlier|native-jump-to-start|native-load-omitted/);

  // On-demand Session Inspector popover opens to show lifetime lane stats.
  view.contextPopoverOpen = true;
  const inspectorMarkup = litText(view.render());
  assert.match(inspectorMarkup, /data-testid="native-analytics-lifetime"/);
  assert.match(inspectorMarkup, /data-testid="native-inspector-total-turns">50</);
  assert.match(
    inspectorMarkup,
    /data-testid="native-inspector-total-compactions">\s*2 · 232k reclaimed/,
  );
  assert.match(inspectorMarkup, /50 user · 50 assistant/);
  assert.match(inspectorMarkup, /showing from #401 of 404/);

  // Far from the top nothing loads; within a screen and a half it does, once.
  const { loadEarlierNearTop } =
    await import('./native-session-view/native-session-view-paging.js');
  const window = buildNativeHistoryWindowSummary(view.historyObservation);
  fakeTimelineEl.scrollTop = 700;
  loadEarlierNearTop(view, window);
  assert.equal(loadEarlierCalls.length, 0);
  fakeTimelineEl.scrollTop = 120;
  view.follow = { following: false, unseen: 0 };
  rowTop = 40;
  loadEarlierNearTop(view, window);
  assert.deepEqual(loadEarlierCalls, [{ sessionId: session.id, limit: undefined }]);
  assert.equal(view.transcript.events[0]?.sequence, 201);
  assert.equal(view.follow.unseen, 0, 'older rows are not news');
  // The page above pushes the first visible row down by 650px before the update completes.
  rowTop = 690;
  resolveUpdate?.();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(fakeTimelineEl.scrollTop, 120 + 650);
});

test('fixedTarget (Co-Pilot) sessions expose Resume conversation and Resume & Send when closed/failed while compact split tiles stay read-only', async () => {
  stored.clear();
  const { computeCanResume, computeCanResumeSend } =
    await import('./native-session-view/native-session-view-model.js');
  const closedCopilot: NativeSessionInfo = {
    id: 'copilot-c8c9669e',
    executionNodeId: 'local',
    runner: 'codex',
    model: 'gpt-5.4',
    mode: 'default',
    approvalMode: 'bypass',
    cwd: '/Users/me/farmslot',
    state: 'closed',
    processPid: 4242,
    processStopped: true,
    recovery: 'Native host refreshed while idle. Resume to continue this session.',
    generation: 'gen-1',
    version: '1.0.0',
    hostPid: 1234,
    executable: '/usr/local/bin/codex',
    accountMode: 'native',
    nativeSessionId: 'native-copilot-thread-1',
    accountContextId: 'acct-1',
    ownerPrincipalId: 'principal-1',
    capabilities: {
      modes: ['default', 'plan'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      resume: true,
      steer: false,
      interrupt: true,
    },
  };
  const resumedCopilot: NativeSessionInfo = {
    ...closedCopilot,
    state: 'idle',
    processStopped: false,
    recovery: undefined,
    generation: 'gen-2',
  };

  const ensureCalls: Array<{ resume?: NativeSessionInfo } | undefined> = [];
  const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const view = new NativeSessionView();
  Object.defineProperty(view, 'isConnected', { value: true });
  view.fixedTarget = true;
  view.ensureSession = async (options) => {
    ensureCalls.push(options);
    return resumedCopilot;
  };
  view.fixture = {
    catalog: async () => ({ runners: [], contexts: [] }),
    list: async () => ({ sessions: [] }),
    read: async () => ({
      session: resumedCopilot,
      events: [],
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    }),
  };
  view.api = {
    async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      sentRequests.push({ method, params: params ?? {} });
      return {
        commandId: params?.commandId ?? 'cmd-1',
        state: 'accepted',
        submitted: true,
        accepted: true,
      } as T;
    },
  };
  Reflect.set(view, 'storageScope', 'fixture');
  Reflect.set(view, 'connected', true);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'selectedId', closedCopilot.id);
  Reflect.set(view, 'selectedNodeId', 'local');
  Reflect.set(view, 'session', closedCopilot);
  Reflect.set(view, 'historyObservation', {
    status: 'ready',
    data: {
      session: closedCopilot,
      events: [],
      cursor: 0,
      hasMore: false,
      commands: [],
      pendingRequests: [],
    },
  });

  // 1. Full Co-Pilot (fixedTarget=true, compact=false) exposes Resume conversation and Resume & Send.
  assert.equal(computeCanResume(view, closedCopilot), true);
  assert.equal(computeCanResumeSend(view, closedCopilot), true);
  const fullClosedMarkup = litText(view.render());
  assert.match(fullClosedMarkup, /data-testid="native-resume"/);
  assert.match(fullClosedMarkup, /Resume conversation/);
  assert.match(fullClosedMarkup, /Resume &amp; Send|Resume & Send/);

  // 2. Co-Pilot overlay drawer (fixedTarget=true, compact=true, ensureSession wired) also allows Resume.
  view.compact = true;
  assert.equal(computeCanResume(view, closedCopilot), true);

  // 3. Compact split-view tile (compact=true without ensureSession) still omits Resume.
  const compactTile = new NativeSessionView();
  compactTile.compact = true;
  compactTile.fixedTarget = true;
  assert.equal(computeCanResume(compactTile, closedCopilot), false);
  compactTile.fixedTarget = false;
  assert.equal(computeCanResume(compactTile, closedCopilot), false);

  // 4. Clicking Resume conversation calls ensureSession({ resume }) preserving Co-Pilot identity.
  view.compact = false;
  await view.create(closedCopilot);
  assert.equal(ensureCalls.length, 1);
  assert.equal(ensureCalls[0]?.resume?.id, closedCopilot.id);
  assert.equal(ensureCalls[0]?.resume?.nativeSessionId, closedCopilot.nativeSessionId);
  assert.equal(view.selectedId, closedCopilot.id);
  assert.equal(view.session?.state, 'idle');
  assert.equal(sentRequests.length, 0);

  // 5. Typing a message on a closed Co-Pilot session and hitting Send resumes and delivers seamlessly.
  Reflect.set(view, 'session', closedCopilot);
  Reflect.set(view, 'caughtUp', true);
  Reflect.set(view, 'draft', 'Continue checking fleet health');
  await view.send();
  assert.equal(ensureCalls.length, 2);
  assert.equal(ensureCalls[1]?.resume?.id, closedCopilot.id);
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0]?.method, Methods.NATIVE_SESSION_SEND);
  assert.equal(sentRequests[0]?.params.sessionId, closedCopilot.id);
  assert.equal(sentRequests[0]?.params.text, 'Continue checking fleet health');
});

/** The composer textarea's @input handler, found by its data-testid in the rendered templates. */
function composerInputHandler(rendered: unknown): (event: { target: { value: string } }) => void {
  const stack: unknown[] = [rendered];
  while (stack.length) {
    const next = stack.pop();
    if (Array.isArray(next)) stack.push(...next);
    if (!next || typeof next !== 'object' || !('strings' in next) || !('values' in next)) continue;
    const strings: unknown = Reflect.get(next, 'strings');
    const values: unknown = Reflect.get(next, 'values');
    if (!Array.isArray(strings) || !Array.isArray(values)) continue;
    if (strings.join('').includes('data-testid="native-message"')) {
      const index = strings.findIndex((chunk) => String(chunk).trimEnd().endsWith('@input='));
      const handler = values[index];
      assert.equal(typeof handler, 'function');
      return (event) => Reflect.apply(handler as (event: unknown) => void, undefined, [event]);
    }
    stack.push(...values);
  }
  throw new Error('composer textarea not rendered');
}

test('typing plain text skips the view update and writes the draft once typing pauses', async () => {
  const { flushDraftPersist } =
    await import('./native-session-view/native-session-view-composer-renderers.js');
  mock.timers.enable({ apis: ['setTimeout'] });
  const { view, disconnect } = approvalComposer('ask');
  const shouldUpdate = (changed: Map<PropertyKey, unknown>): boolean =>
    Reflect.get(view, 'shouldUpdate').call(view, changed);
  const draftKey = view.sessionKey(`draft:${view.selectedId}`);
  try {
    stored.delete(draftKey);
    const type = composerInputHandler(view.render());
    type({ target: { value: 'h' } });
    // Empty to text changes what renders: the send button and steer chips follow it.
    assert.equal(shouldUpdate(new Map([['draft', '']])), true);
    for (const value of ['he', 'hel', 'hello']) {
      type({ target: { value } });
      assert.equal(shouldUpdate(new Map([['draft', '']])), false, `no render for "${value}"`);
      assert.equal(stored.has(draftKey), false, 'no localStorage write per keystroke');
    }
    // Another change in the same update still renders.
    type({ target: { value: 'hello!' } });
    assert.equal(
      shouldUpdate(
        new Map<PropertyKey, unknown>([
          ['draft', ''],
          ['busy', false],
        ]),
      ),
      true,
    );
    // A slash command renders its menu on every keystroke.
    type({ target: { value: '/' } });
    assert.equal(shouldUpdate(new Map([['draft', '']])), true);
    type({ target: { value: '/co' } });
    assert.equal(shouldUpdate(new Map([['draft', '']])), true);
    type({ target: { value: 'final words' } });
    mock.timers.tick(299);
    assert.equal(stored.has(draftKey), false);
    mock.timers.tick(1);
    assert.equal(stored.get(draftKey), 'final words');
    // Teardown writes a draft still waiting on its pause.
    type({ target: { value: 'final words, more' } });
    flushDraftPersist(view);
    assert.equal(stored.get(draftKey), 'final words, more');
  } finally {
    mock.timers.reset();
    disconnect();
  }
});

test('Reply sits on each message, targets it, and is dropped with the conversation', () => {
  const view = new NativeSessionView();
  const session = { id: 'sess-1', executionNodeId: 'local', runner: 'claude' };
  Object.defineProperty(view, 'inputAllowed', { configurable: true, value: true });
  Object.assign(view, { session, selectedId: 'sess-1' });
  const entry = (key: number, kind: 'user' | 'assistant', text: string) => ({
    key,
    kind,
    text,
    event: {
      sequence: key,
      sessionId: 'sess-1',
      generation: 'gen-1',
      type: 'text.delta',
      at: '2026-12-23T00:00:00.000Z',
      text,
    },
  });
  const render = (item: ReturnType<typeof entry>) =>
    Reflect.apply(renderTimelineEntry, undefined, [view, item, session]);

  const answer = render(entry(2, 'assistant', 'Which log?'));
  assert.equal(litBinding(answer, '?replyable='), true);
  const reply = litBinding(answer, '@chat-reply=');
  assert(typeof reply === 'function');
  Reflect.apply(reply, undefined, []);
  assert.deepEqual(Reflect.get(view, 'replyTarget'), {
    author: 'assistant',
    label: 'claude',
    preview: 'Which log?',
    quote: 'Which log?',
  });
  litButtonClick(render(entry(1, 'user', 'My question')), 'native-message-reply')?.();
  assert.equal(Reflect.get(view, 'replyTarget')?.preview, 'My question');

  const update = (changed: string) =>
    Reflect.apply(Reflect.get(view, 'willUpdate'), view, [new Map([[changed, 'before']])]);
  update('busy');
  assert.ok(Reflect.get(view, 'replyTarget'), 'kept while the same conversation updates');
  Reflect.set(view, 'pastePreviewId', 'p1');
  update('selectedId');
  assert.equal(Reflect.get(view, 'replyTarget'), undefined);
  assert.equal(Reflect.get(view, 'pastePreviewId'), '');

  Object.defineProperty(view, 'inputAllowed', { configurable: true, value: false });
  assert.equal(litBinding(render(entry(2, 'assistant', 'Which log?')), '?replyable='), false);
  assert.equal(
    litButtonClick(render(entry(1, 'user', 'My question')), 'native-message-reply'),
    undefined,
  );
});

test('relays and watch wakes are tagged with who sent them, not shown as You', () => {
  const view = new NativeSessionView();
  const session = { id: 'sess-1', executionNodeId: 'local', runner: 'claude' };
  Object.defineProperty(view, 'inputAllowed', { configurable: true, value: true });
  Object.assign(view, { session, selectedId: 'sess-1' });
  const render = (text: string) => {
    const event = { sequence: 1, sessionId: 'sess-1', generation: 'gen-1', text };
    const item = { key: 1, kind: 'user', text, event: { ...event, type: 'command.submitted' } };
    return Reflect.apply(renderTimelineEntry, undefined, [view, item, session]);
  };
  for (const [text, author, className, badge] of [
    ['Ship it', 'You', 'user', 'You'],
    ['Why [from: worker]?', 'You', 'user', 'You'],
    ['[from: worker | waiting] approve?', 'worker', 'user relay', 'From worker'],
    ['[watch:interval] tick 1/3', 'Watch · interval', 'user relay', 'Watch · interval'],
  ] as const) {
    const markup = litText(render(text)).replace(/\s+/g, ' ');
    assert.ok(markup.includes(`class="${className}"`), `${text}: ${markup}`);
    assert.ok(markup.includes(`data-testid="native-message-author">${badge}</span>`), markup);
    litButtonClick(render(text), 'native-message-reply')?.();
    assert.equal(Reflect.get(view, 'replyTarget')?.label, author);
  }
});

test('a chat message shows Reply beside Copy only when it can be replied to', () => {
  const element = new ChatMessageElement();
  // Sanitizing the markdown needs a DOM; the buttons around it do not.
  Object.defineProperty(element, 'markdownHtml', { value: () => 'Done.' });
  element.message = {
    id: 'm1',
    role: 'assistant',
    content: 'Done.',
    timestamp: '2026-12-23T00:00:00.000Z',
  };
  assert.equal(litButtonClick(element.render(), 'chat-reply-message'), undefined);
  element.replyable = true;
  assert.match(litText(element.render()), /Copy\s*<\/button>\s*<button[^>]*chat-reply-message/);
  let replies = 0;
  element.addEventListener('chat-reply', () => (replies += 1));
  litButtonClick(element.render(), 'chat-reply-message')?.();
  assert.equal(replies, 1);
});
