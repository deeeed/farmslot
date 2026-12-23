// Live-tier benchmark, run explicitly because it boots a cold native host: opening a 50 MB, 15,600
// event conversation over a real WebSocket, gateway, host process and journal on disk.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { setup, stopNativeStack } from '@farmslot/agent-runtime/native/durability.test-support';
import {
  LARGE_JOURNAL_EVENTS,
  largeCommandCatalog,
  largeJournalEvent,
} from '@farmslot/agent-runtime/native/manager/large-journal.test-support';
import { makeInfo } from '@farmslot/agent-runtime/native/manager/session-state.test-support';
import {
  Methods,
  type NativeConversationReset,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadParams,
  type NativeSessionReadResult,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';
import { readNativeHistory, retainNativeMessages } from '@farmslot/protocol/client-cache';

const BUDGET_MS = 500;
const native = setup();
const home = mkdtempSync(path.join(tmpdir(), 'native-conversation-open-rpc-'));
Object.assign(process.env, {
  FARMSLOT_HOME: home,
  FARMSLOT_NATIVE_STATE_DIR: native.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'alice',
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  GATEWAY_HOST: '127.0.0.1',
});

// A closed session's journal, as an earlier host left it.
const info = makeInfo('large-journal', {
  ownerPrincipalId: 'alice',
  cwd: native.cwd,
  state: 'closed',
  processStopped: true,
  availableCommands: largeCommandCatalog,
});
const journal = path.join(native.root, 'sessions', `${info.id}.journal`);
mkdirSync(path.dirname(journal), { recursive: true, mode: 0o700 });
const lines = [JSON.stringify({ info, context: {} })];
for (let sequence = 1; sequence <= LARGE_JOURNAL_EVENTS; sequence++)
  lines.push(JSON.stringify({ event: largeJournalEvent(info.id, sequence) }));
writeFileSync(journal, `${lines.join('\n')}\n`, { mode: 0o600 });

const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../server.js');
const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');

const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
runtime.writer.createPrincipal(
  { type: 'person', displayName: 'alice' },
  [{ role: 'admin', scope: { kind: 'global' } }],
  'alice',
);
const secret = runtime.writer.issueCredential('alice', 'bench').secret;
const grant = await runtime.writer.exchangePersonCredential(secret, {
  deviceName: 'bench',
  deviceKind: 'cli',
});
const server = createServer();
const wss = createWebSocketServer(server, runtime);
let client: Awaited<ReturnType<InstanceType<typeof GatewayClient>['connect']>> | undefined;
after(async () => {
  client?.close();
  for (const socket of wss.clients) socket.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetServerGlobalsForTests();
  await stopNativeStack(native);
  rmSync(home, { recursive: true, force: true });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
client = await new GatewayClient({
  url: `ws://127.0.0.1:${address.port}`,
  timeout: 60_000,
  credential: { token: grant.accessToken },
}).connect();
const rpc = client;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const target = { sessionId: info.id, executionNodeId: 'local' };
const read = (params: NativeSessionReadParams) =>
  rpc.call<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, params);

test('a 50 MB conversation opens within budget and its history reads the end first', async (t) => {
  // Any live session boots the host; the large one is then only read.
  await rpc.call<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_CREATE, {
    runner: 'codex',
    cwd: native.cwd,
  });
  const size = statSync(journal).size;
  assert.ok(size > 45e6);

  const opened: number[] = [];
  let first: NativeConversationReset | undefined;
  for (let round = 0; round < 5; round++) {
    const started = performance.now();
    const result = await rpc.call<NativeSessionSubscribeResult>(
      Methods.NATIVE_SESSION_SUBSCRIBE,
      target,
    );
    opened.push(performance.now() - started);
    assert.equal(result.kind, 'reset');
    if (result.kind !== 'reset') return;
    assert.equal(result.snapshot.cursor, LARGE_JOURNAL_EVENTS);
    assert.equal(result.snapshot.truncated, true);
    assert.equal(result.snapshot.openingPrompt?.text, 'Prompt 0');
    first = result.snapshot;
    await rpc.call(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId: result.subscriptionId });
  }

  let requests = 0;
  let received = 0;
  const count = async (params: NativeSessionReadParams) => {
    const data = await read(params);
    requests++;
    received += bytes(data);
    return data;
  };
  let started = performance.now();
  const latest = await readNativeHistory(
    target,
    undefined,
    async (params) => ({ data: await count(params) }),
    new AbortController().signal,
  );
  const tail = { ms: performance.now() - started, requests, received };

  // What the reader did before: every page from the first event.
  [requests, received] = [0, 0];
  started = performance.now();
  let events: NativeSessionEvent[] = [];
  const raw = new Map<number, NativeSessionEvent['data']>();
  for (let cursor: number | undefined, more = true; more; ) {
    const page = await count({ ...target, ...(cursor ? { after: cursor } : {}), limit: 200 });
    for (const event of page.events) raw.set(event.sequence, event.data);
    events = retainNativeMessages([...events, ...page.events]);
    cursor = page.cursor;
    more = page.hasMore;
  }
  const whole = { ms: performance.now() - started, requests, received };

  // What the frame weighed before: the same events with the runner's own messages.
  assert.ok(first);
  const frame = bytes(first);
  const untrimmed = bytes({
    ...first,
    events: first.events.map((event) => ({ ...event, data: raw.get(event.sequence) })),
  });

  const line = (run: typeof tail) =>
    `${run.ms.toFixed(0)} ms, ${run.requests} requests, ${run.received} bytes`;
  t.diagnostic(`journal: ${size} bytes, ${LARGE_JOURNAL_EVENTS} events`);
  t.diagnostic(`subscribe: ${opened.map((ms) => ms.toFixed(0)).join(', ')} ms`);
  t.diagnostic(`first frame: ${untrimmed} -> ${frame} bytes, ${untrimmed - frame} saved`);
  t.diagnostic(`history from the end: ${line(tail)}`);
  t.diagnostic(`history from the start: ${line(whole)}`);
  assert.deepEqual(latest.data.events, events);
  assert.ok(Math.max(...opened) < BUDGET_MS, `subscribe took ${opened.join(', ')} ms`);
  assert.ok(frame * 2 < untrimmed, `${frame} of ${untrimmed} bytes`);
  assert.ok(tail.received * 5 < whole.received);
});
