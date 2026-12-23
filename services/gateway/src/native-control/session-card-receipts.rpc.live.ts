// Live-tier WebSocket canary for synced card receipts, run explicitly because it boots a cold
// native host: two signed-in devices of one operator watch the same conversation over real sockets
// while the fixture runner emits real `farmslot-card` blocks.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { setup, stopNativeStack } from '@farmslot/agent-runtime/native/durability.test-support';
import {
  Events,
  type InteractiveCardReceipt,
  Methods,
  type NativeSessionCardReceiptsChangedPayload,
  type NativeSessionCardReceiptsResult,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSubscribeResult,
} from '@farmslot/protocol';
import { CardReceiptSync, nativeTimeline } from '@farmslot/protocol/client-cache';
import { extractConversationArtifacts } from '@farmslot/protocol/native-session-models';

const native = setup();
const cards = ['dismiss-me', 'answer-me', 'dispatch-me']
  .map((id) => {
    const card = {
      version: 1,
      kind: 'choice',
      id,
      title: 'Same title',
      questions: [{ id: 'q', prompt: 'Pick', options: [{ label: 'Yes' }] }],
    };
    return `\`\`\`farmslot-card\n${JSON.stringify(card)}\n\`\`\``;
  })
  .join('\n\n');
const runner = path.join(native.cwd, 'codex');
const plain = readFileSync(runner, 'utf8');
const emitting = plain
  .replace('i<300;i++', 'i<1;i++')
  .replace("delta:'x'", `delta:${JSON.stringify(cards)}`);
assert.notEqual(emitting, plain);
writeFileSync(runner, emitting);

const home = mkdtempSync(path.join(tmpdir(), 'session-card-receipts-rpc-'));
const links = path.join(home, 'links');
Object.assign(process.env, {
  FARMSLOT_HOME: home,
  FARMSLOT_NATIVE_STATE_DIR: native.root,
  FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'alice',
  FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  GATEWAY_HOST: '127.0.0.1',
});
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { createWebSocketServer, resetServerGlobalsForTests } = await import('../server.js');
const { setSessionLinksDirForTests } = await import('./session-links.js');
const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');

setSessionLinksDirForTests(links);
const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
const signIn = async (id: string, deviceName: string) => {
  const credential = runtime.writer.issueCredential(id, deviceName);
  const grant = await runtime.writer.exchangePersonCredential(credential.secret, {
    deviceName,
    deviceKind: 'cli',
  });
  return grant.accessToken;
};
const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
runtime.writer.createPrincipal({ type: 'person', displayName: 'alice' }, admin, 'alice');
runtime.writer.createPrincipal({ type: 'person', displayName: 'mallory' }, [], 'mallory');

const server = createServer();
const wss = createWebSocketServer(server, runtime);
after(async () => {
  for (const connection of connections) connection.close();
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  resetServerGlobalsForTests();
  setSessionLinksDirForTests(undefined);
  await stopNativeStack(native);
  rmSync(home, { recursive: true, force: true });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address !== 'string');
const url = `ws://127.0.0.1:${address.port}`;
const connections: { close(): void }[] = [];
const connect = async (id: string, device: string, timeout = 10_000) => {
  const credential = { token: await signIn(id, device) };
  const connection = await new GatewayClient({ url, timeout, credential }).connect();
  connections.push(connection);
  return connection;
};

const until = async <T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** What one client does: its own stored receipts, the shared sync, and the conversation stream. */
async function device(name: string, session: NativeSessionInfo) {
  const connection = await connect('alice', name);
  const target = { sessionId: session.id, executionNodeId: session.executionNodeId };
  const local = new Map<string, InteractiveCardReceipt>();
  const notices: NativeSessionCardReceiptsChangedPayload[] = [];
  const sync = new CardReceiptSync({
    request: (method, params) => connection.call<NativeSessionCardReceiptsResult>(method, params),
    localReceipts: () => local,
    changed: () => undefined,
    failed: (error) => assert.fail(String(error)),
  });
  connection.onEvent((frame) => {
    if (frame.event !== Events.NATIVE_SESSION_CARD_RECEIPTS_CHANGED) return;
    const payload = frame.payload as NativeSessionCardReceiptsChangedPayload;
    notices.push(payload);
    sync.receive(payload);
  });
  await connection.call<NativeSessionSubscribeResult>(Methods.NATIVE_SESSION_SUBSCRIBE, target);
  await sync.sync(target);
  const scope = `${session.executionNodeId}:${session.id}`;
  return {
    connection,
    notices,
    scope,
    settle: (cardKey: string, receipt: InteractiveCardReceipt) => {
      local.set(cardKey, receipt);
      return sync.push(cardKey, receipt);
    },
    items: async () => {
      const { events } = await connection.call<NativeSessionReadResult>(
        Methods.NATIVE_SESSION_READ,
        { ...target, limit: 500 },
      );
      return extractConversationArtifacts(nativeTimeline(events), {
        sessionScope: scope,
        cardReceipts: new Map([...local, ...sync.synced]),
      });
    },
  };
}

// The first launch boots the native supervisor and host from TS source; keep it out of the canary.
const setupClient = await connect('alice', 'setup', 60_000);
const launch = async (attempts = 3): Promise<{ session: NativeSessionInfo }> => {
  try {
    return await setupClient.call(Methods.NATIVE_SESSION_CREATE, {
      runner: 'codex',
      cwd: native.cwd,
    });
  } catch (error) {
    // A busy machine can miss the host's start window; nothing was created, so ask again.
    const missed =
      error instanceof Error && Reflect.get(error, 'code') === 'NATIVE_HOST_UNAVAILABLE';
    if (missed && attempts > 1) return launch(attempts - 1);
    throw error;
  }
};
const { session } = await launch();

test('cards settled on one device close on the other, survive a restart, and stay owner-scoped', async () => {
  const desk = await device('Command Center', session);
  const phone = await device('Companion', session);
  await setupClient.call(Methods.NATIVE_SESSION_SEND, {
    sessionId: session.id,
    executionNodeId: 'local',
    commandId: 'cards',
    text: 'show cards',
  });
  const open = await until(async () => {
    const items = await desk.items();
    return items.length === 3 ? items : undefined;
  }, 'cards in the transcript');
  assert.deepEqual(
    open.map((item) => item.decisionState),
    ['open', 'open', 'open'],
  );
  const [dismissKey, answerKey, dispatchKey] = open.map((item) => item.cardKey);
  const states = async (on: typeof desk) => (await on.items()).map((item) => item.decisionState);
  const reaches = (on: typeof desk, expected: string[], label: string) =>
    until(async () => JSON.stringify(await states(on)) === JSON.stringify(expected), label);

  await phone.settle(dismissKey!, { phase: 'dismissed' });
  await reaches(desk, ['dismissed', 'open', 'open'], 'dismiss reaches Command Center');
  await desk.settle(answerKey!, { phase: 'submitted', summary: 'Yes' });
  await reaches(phone, ['dismissed', 'handled', 'open'], 'answer reaches Companion');
  await desk.settle(dispatchKey!, { phase: 'dispatched', runId: 'run-7', summary: 'dev' });
  await reaches(phone, ['dismissed', 'handled', 'handled'], 'dispatch reaches Companion');
  assert.deepEqual(phone.notices.at(-1), { sessionId: session.id, executionNodeId: 'local' });

  // Nothing new to store, so nobody is told again.
  const told = phone.notices.length;
  await desk.settle(dispatchKey!, { phase: 'dismissed' });
  assert.equal(phone.notices.length, told);

  const target = { sessionId: session.id };
  const get = (client: typeof setupClient) =>
    client.call<NativeSessionCardReceiptsResult>(Methods.NATIVE_SESSION_CARD_RECEIPTS_GET, target);
  const bare = (key: string | undefined) => key!.slice(desk.scope.length + 1);
  const expected = {
    [bare(dismissKey)]: { phase: 'dismissed' },
    [bare(answerKey)]: { phase: 'submitted', summary: 'Yes' },
    [bare(dispatchKey)]: { phase: 'dispatched', runId: 'run-7', summary: 'dev' },
  };
  // A late resend adds only what is missing, whatever another device settled meanwhile.
  const resend = { [bare(answerKey)]: { phase: 'dismissed' } };
  await setupClient.call(Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE, {
    ...target,
    receipts: resend,
    onlyMissing: true,
  });
  // Reopened from disk, as after a gateway restart.
  setSessionLinksDirForTests(links);
  assert.deepEqual((await get(setupClient)).cardReceipts, expected);
  const read = await setupClient.call<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, {
    ...target,
    limit: 1,
  });
  assert.deepEqual(read.session.cardReceipts, expected);
  const { sessions } = await setupClient.call<{ sessions: NativeSessionInfo[] }>(
    Methods.NATIVE_SESSION_LIST,
    {},
  );
  assert.equal(sessions.find((row) => row.id === session.id)?.cardReceipts, undefined);

  const update = (client: typeof setupClient, receipts: unknown) =>
    client.call(Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE, { ...target, receipts });
  await assert.rejects(
    update(setupClient, { '00000000000001:0': { phase: 'queued' } }),
    /settled card receipt/,
  );
  await assert.rejects(update(setupClient, { nope: { phase: 'dismissed' } }), /card key/);

  // Mallory has no native authority; with the local owner rotated, an admin acts for Mallory and
  // Alice's session is another principal's.
  const mallory = await connect('mallory', 'mallory');
  await assert.rejects(get(mallory), /authority/);
  await assert.rejects(
    update(mallory, { '00000000000001:0': { phase: 'dismissed' } }),
    /authority/,
  );
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'mallory';
  try {
    await assert.rejects(get(setupClient), /another principal scope/);
    await assert.rejects(
      update(setupClient, { '00000000000001:0': { phase: 'dismissed' } }),
      /another principal scope/,
    );
  } finally {
    process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'alice';
  }
  assert.deepEqual((await get(setupClient)).cardReceipts, expected);
});
