import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import {
  NativeConversationLeanReader,
  type NativeConversationUpdate,
  type NativeConversationWirePayload,
  type NativeSessionReadResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { registerNode, unregisterByWs } from '../fleet/machine-registry.js';
import { NodeRpcTimeoutError } from '../fleet/node-rpc.js';
import { createGatewayAuthRuntime } from '../security/auth.js';
import type { ClientState } from '../server/client-state.js';
import { eventFrameText, SerializedPayload } from '../server/event-frame.js';

import { gatherUpdates, REMOTE_DELIVERY_WINDOW_MS } from './native-conversation-delivery.js';
import { NativeConversations } from './native-conversations.js';

const page: NativeSessionReadResult = {
  session: {
    id: 'session',
    generation: 'process',
    hostPid: 1,
    runner: 'codex',
    nativeSessionId: 'conversation',
    ownerPrincipalId: 'farm',
    executionNodeId: 'stream-node',
    accountContextId: 'ambient',
    cwd: '/work',
    executable: '/bin/codex',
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
    },
  },
  events: [],
  commands: [],
  pendingRequests: [],
  cursor: 0,
  hasMore: false,
};
const cursor = {
  executionNodeId: 'stream-node',
  sessionId: 'session',
  hostGeneration: 'host',
  generation: 'process',
  sequence: 0,
};
const initial: Extract<NativeConversationUpdate, { kind: 'reset' }> = {
  kind: 'reset',
  cursor,
  snapshot: { ...page, historyBefore: 0, truncated: false },
};
const delta: Extract<NativeConversationUpdate, { kind: 'delta' }> = {
  kind: 'delta',
  cursor: { ...cursor, sequence: 1 },
  page: {
    ...page,
    cursor: 1,
    events: [
      {
        sessionId: 'session',
        generation: 'process',
        sequence: 1,
        at: '2026-11-07T00:00:00Z',
        type: 'text.delta',
        text: 'committed',
      },
    ],
  },
};
function socket() {
  // ws exposes its accepted-server constructor at runtime but omits it from ClientOptions.
  const ws: WebSocket = Reflect.construct(WebSocket, [null, undefined, {}]);
  Object.defineProperty(ws, 'readyState', { value: WebSocket.OPEN });
  return ws;
}
function client(): ClientState {
  return {
    id: 'viewer',
    ws: socket(),
    authenticated: true,
    terminalHandlers: new Map(),
    workerTerminalHandlers: new Map(),
    ptyHandlers: new Map(),
    terminalIdentities: new Map(),
    workerSessionHistoryHandlers: new Map(),
    workerSessionHistorySubscribeSeq: new Map(),
    terminalSubscribeSeq: new Map(),
    screenHandlers: new Map(),
    thumbnailSubscribed: false,
  };
}
const target = { sessionId: 'session', executionNodeId: 'stream-node' };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Relay payloads reach the socket already serialized; tests read them back as objects. */
function decoded(payload: unknown): unknown {
  return payload instanceof SerializedPayload ? JSON.parse(payload.json) : payload;
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'native-stream-'));
  const previous = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
  runtime.writer.createPrincipal({ type: 'service', displayName: 'Farm' }, roles, 'farm');
  runtime.writer.issueCredential('farm', 'fixture');
  const reader = runtime.writer.createPrincipal(
    { type: 'person', displayName: 'Reader' },
    roles,
    'reader',
  );
  runtime.writer.createPrincipal(
    { type: 'node', displayName: 'Node', machine: 'stream-node', nativeOwnerPrincipalId: 'farm' },
    [],
    'node-stream',
  );
  runtime.writer.issueCredential('node-stream', 'fixture');
  const ws = socket();
  let current = true;
  registerNode(
    'stream-node',
    1,
    ws,
    undefined,
    undefined,
    {
      ownerPrincipalId: 'farm',
      supportsStandaloneDelegation: true,
      conversationStreaming: 1,
    },
    { principalId: 'node-stream', valid: () => current },
  );
  return {
    reader,
    ws,
    revoke() {
      current = false;
    },
    close() {
      unregisterByWs(ws);
      if (previous === undefined) delete process.env.FARMSLOT_HOME;
      else process.env.FARMSLOT_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('remote events arriving with the initial response wait for client activation; readers share one tap', async () => {
  const f = fixture();
  const received: unknown[] = [];
  const a = client(),
    b = client();
  let opens = 0,
    stops = 0;
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) {
      stops++;
      return { ok: true };
    }
    opens++;
    const params = value as { subscriptionId: string };
    // This event arrives before the await continuation of the subscribe RPC.
    broker.accept(f.ws, { ...delta, subscriptionId: params.subscriptionId });
    return initial;
  });
  try {
    const first = await broker.subscribe(
      a,
      target,
      () => f.reader,
      (_event, payload) => received.push(decoded(payload)),
    );
    assert.equal(first.kind, 'reset');
    assert.deepEqual(received, []);
    const second = await broker.subscribe(
      b,
      target,
      () => f.reader,
      () => undefined,
    );
    assert.equal(opens, 1);
    assert.equal(second.kind, 'reset');
    if (second.kind === 'reset') assert.equal(second.snapshot.events[0].text, 'committed');
    broker.activate(a, first.subscriptionId);
    await settle();
    assert.equal(received.length, 1);
    broker.unsubscribe(a, first.subscriptionId);
    assert.equal(stops, 0);
    broker.unsubscribe(b, second.subscriptionId);
    await settle();
    assert.equal(stops, 1);
  } finally {
    broker.disconnect(a);
    broker.disconnect(b);
    f.close();
  }
});

test('each relayed update is serialized once for every viewer of its source', async (t) => {
  const f = fixture();
  const a = client(),
    b = client();
  const frames: string[] = [];
  let seq = 0;
  // The server writes each emitted payload into its event frame the same way.
  const emit = (event: string, payload: unknown) =>
    frames.push(eventFrameText(event, payload, ++seq));
  let tap = '';
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    tap = (value as { subscriptionId: string }).subscriptionId;
    return initial;
  });
  const stringify = JSON.stringify;
  const carriesDelta = (value: unknown): boolean =>
    !!value &&
    typeof value === 'object' &&
    (('kind' in value && value.kind === 'delta') ||
      ('payload' in value && carriesDelta(value.payload)));
  let serializations = 0;
  t.mock.method(JSON, 'stringify', (...args: Parameters<typeof JSON.stringify>) => {
    if (carriesDelta(args[0])) serializations++;
    return stringify(...args);
  });
  try {
    const first = await broker.subscribe(a, target, () => f.reader, emit);
    const second = await broker.subscribe(b, target, () => f.reader, emit);
    broker.activate(a, first.subscriptionId);
    broker.activate(b, second.subscriptionId);
    await settle();
    broker.accept(f.ws, { ...delta, subscriptionId: tap });
    await settle();
    t.mock.restoreAll();
    assert.equal(serializations, 1, 'one serialization of the update, none per viewer frame');
    const { subscriptionId: _node, ...update } = { ...delta, subscriptionId: 'node' };
    assert.deepEqual(
      frames.map((frame) => JSON.parse(frame)),
      [first, second].map(({ subscriptionId }, index) => ({
        type: 'event',
        event: 'native.session.delta',
        payload: { ...update, subscriptionId },
        seq: index + 1,
      })),
    );
  } finally {
    t.mock.restoreAll();
    broker.disconnect(a);
    broker.disconnect(b);
    f.close();
  }
});
test('a remote viewer gets one frame per window, a local one each update at once', async (t) => {
  const f = fixture();
  const viewers = {
    local: client(),
    remote: { ...client(), remote: true },
    lean: { ...client(), remote: true },
  };
  const got = { local: [], remote: [], lean: [] } as Record<
    keyof typeof viewers,
    NativeConversationWirePayload[]
  >;
  let tap = '';
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    tap = (value as { subscriptionId: string }).subscriptionId;
    return initial;
  });
  const update = (sequence: number, text = `t${sequence}`): NativeConversationUpdate => ({
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: { cursor: sequence, events: [{ ...delta.page.events[0]!, sequence, text }] },
  });
  const sizes = () => Object.values(got).map(({ length }) => length);
  const names = Object.keys(viewers) as Array<keyof typeof viewers>;
  try {
    for (const name of names) {
      const { subscriptionId } = await broker.subscribe(
        viewers[name],
        { ...target, ...(name === 'lean' ? { leanDeltas: true } : {}) },
        () => f.reader,
        (_event, payload) => got[name].push(decoded(payload) as (typeof got)[typeof name][number]),
      );
      broker.activate(viewers[name], subscriptionId);
    }
    await settle();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const sequence of [1, 2, 3]) {
      broker.accept(f.ws, { ...update(sequence), subscriptionId: tap });
      await settle();
    }
    t.mock.timers.tick(REMOTE_DELIVERY_WINDOW_MS - 1);
    await settle();
    assert.deepEqual(sizes(), [3, 0, 0]);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(sizes(), [3, 1, 1]);
    const [frame, lean] = [got.remote[0]!, got.lean[0]!];
    assert(frame.kind === 'delta' && lean.kind === 'lean-delta');
    assert.deepEqual([frame.cursor.sequence, frame.page.cursor], [3, 3]);
    assert.deepEqual(
      frame.page.events.map(({ text }) => text),
      ['t1', 't2', 't3'],
    );
    const { subscriptionId: _viewer, ...plain } = frame;
    assert.deepEqual(new NativeConversationLeanReader().read(lean), plain);

    broker.accept(f.ws, { ...update(4, 'x'.repeat(70_000)), subscriptionId: tap });
    await settle();
    assert.deepEqual(sizes(), [4, 2, 2], 'a large update does not wait');

    broker.accept(f.ws, { ...update(5), subscriptionId: tap });
    broker.disconnect(viewers.remote);
    t.mock.timers.tick(REMOTE_DELIVERY_WINDOW_MS);
    await settle();
    assert.deepEqual(sizes(), [5, 2, 3], 'nothing is sent to a viewer that left');
  } finally {
    t.mock.timers.reset();
    for (const viewer of Object.values(viewers)) broker.disconnect(viewer);
    f.close();
  }
});

test('gathering keeps the newest metadata and never crosses a reset', () => {
  const step = (sequence: number, page: object = {}): NativeConversationUpdate => ({
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: { cursor: sequence, events: [], ...page },
  });
  const omitted = { commands: 1, pendingRequests: 0 };
  assert.deepEqual(
    gatherUpdates([
      step(1, { commands: [], metadataOmitted: omitted }),
      step(2, { metadataOmitted: null }),
      initial,
      step(3),
    ]),
    [step(2, { commands: [], metadataOmitted: null }), initial, step(3)],
  );
});

test('invalid cursor opens no tap; current node revocation terminates an idle subscription', async () => {
  const f = fixture();
  const c = client();
  const received: unknown[] = [];
  let opens = 0,
    stops = 0;
  const broker = new NativeConversations(async (_node, method) => {
    if (method.endsWith('unsubscribe')) {
      stops++;
      return { ok: true };
    }
    opens++;
    return initial;
  });
  try {
    await assert.rejects(
      broker.subscribe(
        c,
        { ...target, after: { ...cursor, sequence: -1 } },
        () => f.reader,
        () => undefined,
      ),
      { code: 'INVALID_PARAMS' },
    );
    assert.equal(opens, 0);
    const result = await broker.subscribe(
      c,
      target,
      () => f.reader,
      (_event, payload) => received.push(decoded(payload)),
    );
    broker.activate(c, result.subscriptionId);
    f.revoke();
    broker.reconcile();
    await settle();
    assert.deepEqual(received, [
      { subscriptionId: result.subscriptionId, kind: 'terminal', reason: 'access-denied' },
    ]);
    assert.equal(stops, 1);
  } finally {
    broker.disconnect(c);
    f.close();
  }
});

test('failed initial identity validation releases the remote tap', async () => {
  const f = fixture();
  let stops = 0;
  const broker = new NativeConversations(async (_node, method) => {
    if (method.endsWith('unsubscribe')) {
      stops++;
      return { ok: true };
    }
    assert.equal(initial.kind, 'reset');
    return {
      ...initial,
      snapshot: { ...initial.snapshot, session: { ...page.session, ownerPrincipalId: 'foreign' } },
    };
  });
  try {
    await assert.rejects(
      broker.subscribe(
        client(),
        target,
        () => f.reader,
        () => undefined,
      ),
      { code: 'NATIVE_SOURCE_UNAVAILABLE' },
    );
    await settle();
    assert.equal(stops, 1);
  } finally {
    f.close();
  }
});

test('the only viewer resumes from its cursor after it left or dropped; an unused hold ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  let upstream = '';
  const calls: string[] = [];
  const broker = new NativeConversations(async (_node, method, value) => {
    calls.push(method.split('.').at(-1)!);
    if (method.endsWith('unsubscribe')) return { ok: true };
    upstream = (value as { subscriptionId: string }).subscriptionId;
    return initial;
  });
  const open = (viewer: ClientState, after?: typeof cursor) =>
    broker.subscribe(
      viewer,
      { ...target, ...(after ? { after } : {}) },
      () => f.reader,
      () => undefined,
    );
  try {
    const [phone, back] = [client(), client()];
    await open(phone);
    broker.disconnect(phone);
    broker.accept(f.ws, { ...delta, subscriptionId: upstream });
    const resumed = await open(back, cursor);
    assert(resumed.kind === 'replay');
    assert.deepEqual(
      resumed.page.events.map(({ sequence }) => sequence),
      [1],
    );
    t.mock.timers.tick(10 * 60_000);
    assert.deepEqual(calls, ['subscribe'], 'a returned viewer ends the hold, not the source');

    broker.leave(back, resumed.subscriptionId);
    t.mock.timers.tick(4 * 60_000);
    assert.deepEqual(calls, ['subscribe']);
    t.mock.timers.tick(60_000);
    assert.deepEqual(calls, ['subscribe', 'unsubscribe']);
    await open(client(), cursor);
    assert.deepEqual(calls, ['subscribe', 'unsubscribe', 'subscribe']);
  } finally {
    f.close();
  }
});

// The node's one connection carries every chat and command on that machine.
test('a late unsubscribe reply keeps the node connection; a refused one closes it', async (t) => {
  for (const [failure, closes] of [
    [new NodeRpcTimeoutError('stream-node', 30_000), []],
    [new Error('Node could not stop the stream'), [1011]],
  ] as const) {
    const f = fixture();
    const closed: number[] = [];
    t.mock.method(f.ws, 'close', (code: number) => closed.push(code));
    const broker = new NativeConversations(async (_node, method) => {
      if (method.endsWith('unsubscribe')) throw failure;
      return initial;
    });
    const viewer = client();
    try {
      const { subscriptionId } = await broker.subscribe(
        viewer,
        target,
        () => f.reader,
        () => undefined,
      );
      broker.unsubscribe(viewer, subscriptionId);
      await settle();
      assert.deepEqual(closed, closes, failure.message);
    } finally {
      f.close();
    }
  }
});

// The frames the node sends when one chat goes over its share of the link: see
// services/node/src/native-conversation-stream.test.ts.
test('a stream the node ended stops its viewer only; a sibling on that link still gets updates', async () => {
  const f = fixture();
  const taps = new Map<string, string>();
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    const { sessionId, subscriptionId } = value as { sessionId: string; subscriptionId: string };
    taps.set(sessionId, subscriptionId);
    return {
      ...initial,
      cursor: { ...cursor, sessionId },
      snapshot: { ...initial.snapshot, session: { ...page.session, id: sessionId } },
    };
  });
  const viewers = new Map(['busy', 'sibling'].map((id) => [id, client()]));
  const received = new Map<string, unknown[]>();
  try {
    for (const [sessionId, viewer] of viewers) {
      const got: unknown[] = [];
      received.set(sessionId, got);
      const { subscriptionId } = await broker.subscribe(
        viewer,
        { ...target, sessionId },
        () => f.reader,
        (_event, payload) => got.push(decoded(payload)),
      );
      broker.activate(viewer, subscriptionId);
    }
    broker.accept(f.ws, {
      kind: 'terminal',
      reason: 'resync-required',
      subscriptionId: taps.get('busy')!,
    });
    broker.accept(f.ws, {
      ...delta,
      cursor: { ...delta.cursor, sessionId: 'sibling' },
      page: {
        ...delta.page,
        session: { ...page.session, id: 'sibling' },
        events: delta.page.events.map((event) => ({ ...event, sessionId: 'sibling' })),
      },
      subscriptionId: taps.get('sibling')!,
    });
    await settle();
    const kinds = (id: string) =>
      received.get(id)!.map((payload) => {
        const update = payload as NativeConversationUpdate;
        return update.kind === 'terminal' ? update.reason : update.kind;
      });
    assert.deepEqual(kinds('busy'), ['resync-required']);
    assert.deepEqual(kinds('sibling'), ['delta']);
  } finally {
    for (const viewer of viewers.values()) broker.disconnect(viewer);
    f.close();
  }
});

test('a busy node refusal keeps its code for the viewer', async () => {
  const f = fixture();
  const broker = new NativeConversations(async (_node, method) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    throw Object.assign(new Error('The node link is too busy'), {
      code: 'NATIVE_SOURCE_UNAVAILABLE',
    });
  });
  try {
    await assert.rejects(
      broker.subscribe(
        client(),
        target,
        () => f.reader,
        () => undefined,
      ),
      // The server answers with the code of this class only.
      (error) => error instanceof GatewayMethodError && error.code === 'NATIVE_SOURCE_UNAVAILABLE',
    );
  } finally {
    f.close();
  }
});

test('streamed worker metadata uses the same acceptance policy as explicit history reads', async () => {
  const { nativeWorkerEffectiveSession } = await import('../runners/native/worker-history.js');
  const { storedRun } = await import('../../../../packages/protocol/test/fixtures/run.js');
  const { session } = page;
  const controllable = {
    ...session,
    capabilities: { ...session.capabilities, cancelQueued: true, steer: true },
  };
  const context = {
    id: 'worker',
    runId: 'run',
    slotId: 'slot',
    role: 'primary' as const,
    status: 'working' as const,
    label: 'Worker',
  };
  const run = storedRun('run', {
    slotId: 'slot',
    agentContexts: [context],
    acceptanceRegistration: {
      schemaVersion: 1,
      runId: 'run',
      revision: 1,
      intake: {
        provider: 'github',
        repository: 'example/repo',
        prNumber: 1,
        headSha: 'a'.repeat(40),
        capturedAt: '2026-11-07T00:00:00Z',
      },
      original: [],
      derived: [],
      units: [],
    },
  });
  const effective = nativeWorkerEffectiveSession(run, context.id, controllable);
  assert.equal(effective.capabilities.steer, undefined);
  assert.equal(effective.capabilities.cancelQueued, undefined);
  assert.equal(effective.capabilities.interrupt, controllable.capabilities.interrupt);
  assert.equal(
    nativeWorkerEffectiveSession(
      { ...run, acceptanceRegistration: undefined },
      context.id,
      controllable,
    ),
    controllable,
  );
  assert.equal(
    nativeWorkerEffectiveSession(
      { ...run, agentContexts: [{ ...context, role: 'review' }] },
      context.id,
      controllable,
    ),
    controllable,
  );
});

test('queued updates drain in order under one authorization pass', async () => {
  const f = fixture();
  const c = client();
  const received: { kind: string; subscriptionId: string; cursor?: { sequence: number } }[] = [];
  const step = (sequence: number): NativeConversationUpdate => ({
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      ...page,
      cursor: sequence,
      events: [
        {
          sessionId: 'session',
          generation: 'process',
          sequence,
          at: '2026-11-07T00:00:00Z',
          type: 'text.delta',
          text: `chunk ${sequence}`,
        },
      ],
    },
  });
  let principalReads = 0;
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    const params = value as { subscriptionId: string };
    // Five updates arrive before the client activates, so they queue for one drain.
    for (let sequence = 1; sequence <= 5; sequence++)
      broker.accept(f.ws, { ...step(sequence), subscriptionId: params.subscriptionId });
    return initial;
  });
  try {
    const result = await broker.subscribe(
      c,
      target,
      () => {
        principalReads++;
        return f.reader;
      },
      (_event, payload) => received.push(decoded(payload) as (typeof received)[number]),
    );
    principalReads = 0;
    broker.activate(c, result.subscriptionId);
    await settle();
    assert.deepEqual(
      received.map((payload) => [payload.kind, payload.cursor?.sequence, payload.subscriptionId]),
      [1, 2, 3, 4, 5].map((sequence) => ['delta', sequence, result.subscriptionId]),
    );
    // One authorization (two reads) for the pass, then one reader check per emitted update.
    // Authorizing per update would read the principal three times per update.
    assert.equal(principalReads, 2 + 5);
  } finally {
    broker.disconnect(c);
    f.close();
  }
});

test('a reader change seen mid-batch stops the rest of that batch', async () => {
  const f = fixture();
  const c = client();
  const received: { kind: string; reason?: string; cursor?: { sequence: number } }[] = [];
  const step = (sequence: number): NativeConversationUpdate => ({
    kind: 'delta',
    cursor: { ...cursor, sequence },
    page: {
      ...page,
      cursor: sequence,
      events: [
        {
          sessionId: 'session',
          generation: 'process',
          sequence,
          at: '2026-11-07T00:00:00Z',
          type: 'text.delta',
          text: `chunk ${sequence}`,
        },
      ],
    },
  });
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    const params = value as { subscriptionId: string };
    for (let sequence = 1; sequence <= 5; sequence++)
      broker.accept(f.ws, { ...step(sequence), subscriptionId: params.subscriptionId });
    return initial;
  });
  // After the second update the reader's principal changes (for example a role was removed).
  const changed = { ...f.reader, displayName: 'Changed reader' };
  try {
    const result = await broker.subscribe(
      c,
      target,
      () =>
        received.filter((payload) => payload.kind === 'delta').length >= 2 ? changed : f.reader,
      (_event, payload) => received.push(decoded(payload) as (typeof received)[number]),
    );
    broker.activate(c, result.subscriptionId);
    await settle();
    await settle();
    assert.deepEqual(
      received.map((payload) => payload.cursor?.sequence ?? payload.reason),
      [1, 2, 'access-denied'],
    );
  } finally {
    broker.disconnect(c);
    f.close();
  }
});

test('a viewer far behind on one conversation loses that stream, not its connection', async () => {
  const f = fixture();
  const c = client();
  Object.defineProperty(c.ws, 'close', { value: () => assert.fail('the connection stays up') });
  // Lists and run details queued for the same client are not this conversation's backlog.
  Object.defineProperty(c.ws, 'bufferedAmount', { value: 8 * 1024 * 1024 });
  const kinds: string[] = [];
  const delivered: Array<() => void> = [];
  const taps: string[] = [];
  const broker = new NativeConversations(async (_node, method, value) => {
    if (method.endsWith('unsubscribe')) return { ok: true };
    taps.push((value as { subscriptionId: string }).subscriptionId);
    return initial;
  });
  const send = async (sequence: number) => {
    broker.accept(f.ws, {
      ...delta,
      cursor: { ...delta.cursor, sequence },
      page: {
        ...delta.page,
        cursor: sequence,
        events: [{ ...delta.page.events[0], sequence, text: 'x'.repeat(400 * 1024) }],
      },
      subscriptionId: taps[0],
    });
    await settle();
  };
  try {
    const { subscriptionId } = await broker.subscribe(
      c,
      target,
      () => f.reader,
      (_event, payload, sent) => {
        const update = decoded(payload) as NativeConversationUpdate;
        kinds.push(update.kind === 'terminal' ? update.reason : update.kind);
        if (sent) delivered.push(sent);
      },
    );
    broker.activate(c, subscriptionId);
    await send(1);
    await send(2);
    for (const sent of delivered.splice(0)) sent();
    await send(3);
    await send(4);
    assert.deepEqual(kinds, ['delta', 'delta', 'delta', 'delta'], 'delivered updates do not count');
    await send(5);
    assert.deepEqual(kinds.slice(4), ['resync-required']);
  } finally {
    broker.disconnect(c);
    f.close();
  }
});
