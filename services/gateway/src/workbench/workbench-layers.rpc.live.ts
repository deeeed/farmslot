// Live-tier WebSocket canary for ADR-080 A2, run explicitly because it boots a cold native host:
// a chat gets a checklist, its next runner process can `mark` it, and the workbench answers the
// chat's approval through the same gateway, host and runner protocol a person would use.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  setup,
  stopNativeStack,
  until,
} from '@farmslot/agent-runtime/native/durability.test-support';
import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionTaskAttachResult,
  type NativeSessionTmuxLinksUpdateResult,
  type WorkbenchAttentionAction,
  type WorkbenchAttentionResolveResult,
  type WorkbenchGetResult,
  type WorkbenchListResult,
  type WorkbenchRecord,
  workbenchRowKey,
} from '@farmslot/protocol';
import { NATIVE_SESSION_TASK_ROOT } from '@farmslot/protocol/node/farm-paths';

// A shell started by a farm's gateway carries its settings: none may reach this one.
for (const name of Object.keys(process.env))
  if (name.startsWith('FARMSLOT_')) delete process.env[name];
const native = setup();
const home = mkdtempSync(path.join(tmpdir(), 'workbench-layers-rpc-'));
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
const { setSessionLinksDirForTests } = await import('../native-control/session-links.js');
const { watchNativeSessionTasks } = await import('../native-control/session-task.js');
const { nativeObservations } = await import('../resources/native-observations.js');
const { GatewayClient } = await import('../../../../packages/cli/src/gateway-client.js');

setSessionLinksDirForTests(path.join(home, 'links'));
const stopTaskWatch = watchNativeSessionTasks();
const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
async function tokenOf(id: string, role: 'admin' | 'operator') {
  const roles = [{ role, scope: { kind: 'global' as const } }];
  runtime.writer.createPrincipal({ type: 'person', displayName: id }, roles, id);
  const { secret } = runtime.writer.issueCredential(id, `${id} canary`);
  const device = { deviceName: `${id} canary`, deviceKind: 'cli' as const };
  return (await runtime.writer.exchangePersonCredential(secret, device)).accessToken;
}
const tokens = { alice: await tokenOf('alice', 'admin'), olga: await tokenOf('olga', 'operator') };
const server = createServer();
const wss = createWebSocketServer(server, runtime);
after(async () => {
  stopTaskWatch();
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
const connect = (token: string) =>
  new GatewayClient({
    url: `ws://127.0.0.1:${address.port}`,
    // The first call boots the native host; a busy machine takes a while for that.
    timeout: 60_000,
    credential: { token },
  });
const alice = connect(tokens.alice);
const olga = connect(tokens.olga);
const call = <T>(method: string, params: unknown, client = alice) =>
  client.call(method, params) as Promise<T>;
const create = async (extra: Record<string, unknown> = {}) =>
  (
    await call<{ session: NativeSessionInfo }>(Methods.NATIVE_SESSION_CREATE, {
      runner: 'codex',
      approvalMode: 'ask',
      cwd: native.cwd,
      ...extra,
    })
  ).session;

// The first launch boots the native supervisor and host from TS source; keep it out of the tests.
const chat = await create();
// As at gateway boot: the host's own observation stream is what reports a chat's changes.
await nativeObservations.startLocal('alice');
const key = workbenchRowKey({
  entity: 'native',
  executionNodeId: 'local',
  sessionId: chat.id,
});
const get = () => call<WorkbenchGetResult>(Methods.WORKBENCH_GET, { key });
const row = async (): Promise<WorkbenchRecord | undefined> => {
  const listed = await call<WorkbenchListResult>(Methods.WORKBENCH_LIST, { limit: 50 });
  assert.ok(!listed.stale);
  return listed.rows.find((candidate) => candidate.key === key);
};

test('a checklist attached to a live chat works from its next generation on', async () => {
  const task = {
    sessionId: chat.id,
    source: 'inline',
    checklist: '- [ ] Reproduce\n- [ ] Fix\n',
    acceptanceCriteria: ['The total is right'],
  };
  await assert.rejects(call(Methods.NATIVE_SESSION_TASK_ATTACH, task, olga), /admin|authority/i);
  assert.equal((await row())?.layers.task, undefined);

  const attached = await call<NativeSessionTaskAttachResult>(
    Methods.NATIVE_SESSION_TASK_ATTACH,
    task,
  );
  assert.equal(attached.bound, false);
  const before = await get();
  assert.equal(before.detail.chatTask?.bound, false);
  assert.deepEqual(before.detail.acLedger?.items, [
    { id: attached.task.criteria[0]!.id, text: 'The total is right', status: 'no verdict' },
  ]);

  await call(Methods.NATIVE_SESSION_CLOSE, { sessionId: chat.id });
  const resumed = await create({ resumeSessionId: chat.nativeSessionId });
  assert.equal(resumed.id, chat.id);
  assert.notEqual(resumed.generation, chat.generation);
  assert.equal((await get()).detail.chatTask?.bound, true);

  const dir = path.join(native.cwd, NATIVE_SESSION_TASK_ROOT, chat.id);
  const mark = (step: string) =>
    execFileSync(path.join(dir, 'mark'), [step], {
      cwd: native.cwd,
      env: { ...process.env, FARMSLOT_TASK_DIR: dir },
      stdio: 'pipe',
    });
  mark('start');
  mark('1');
  // The chat is idle and nobody opens it: the node reports the files, so the row follows them.
  await until(async () => (await row())?.layers.task?.completedSteps === 1);
  // Past the refreshes the resume itself caused, only the files can report the second step.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  mark('2');
  await until(async () => (await row())?.layers.task?.completedSteps === 2);
  const { detail } = await get();
  assert.deepEqual(
    detail.checklist?.items.map((item) => item.checked),
    [true, true],
  );
});

test('an approval is answered from its row, and only while it is the same request', async () => {
  await call(Methods.NATIVE_SESSION_SEND, {
    sessionId: chat.id,
    commandId: randomUUID(),
    text: 'approval',
  });
  let action: WorkbenchAttentionAction | undefined;
  await until(async () => Boolean((action = (await row())?.attention.direct?.action)));
  assert.ok(action?.kind === 'native-request');
  const { record, detail } = await get();
  assert.deepEqual(record.attention.direct?.action, action, 'the row and the host agree');
  assert.ok(detail.attention?.kind === 'native-request');
  assert.match(JSON.stringify(detail.attention.event), /fixture tool/);

  const resolve = (changed: Record<string, unknown> = {}, client = alice) =>
    call<WorkbenchAttentionResolveResult>(
      Methods.WORKBENCH_ATTENTION_RESOLVE,
      { key, action: { ...action, ...changed }, decision: 'approve' },
      client,
    );
  const decisions = path.join(native.cwd, 'decisions');
  await assert.rejects(resolve({}, olga), /admin|authority/i);
  await assert.rejects(resolve({ generation: chat.generation }), /has changed/);
  await assert.rejects(resolve({ requestId: 'another' }), /has changed/);
  assert.equal(existsSync(decisions), false, 'a refused answer never reaches the runner');

  assert.deepEqual(await resolve(), { resolved: true });
  await until(() => existsSync(decisions));
  assert.equal(readFileSync(decisions, 'utf8').trim().split('\n').length, 1);
  await until(async () => (await row())?.attention.direct === undefined);
  await assert.rejects(resolve(), /has changed/);
  assert.equal(readFileSync(decisions, 'utf8').trim().split('\n').length, 1);
});

test('tmux links are stored with the chat and shown without claiming liveness', async () => {
  const update = (params: Record<string, unknown>, client = alice) =>
    call<NativeSessionTmuxLinksUpdateResult>(
      Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE,
      { sessionId: chat.id, ...params },
      client,
    );
  const link = { tmuxSession: 'metro', window: '0', role: 'metro', label: 'Metro' };
  await assert.rejects(update({ add: [link] }, olga), /admin|authority/i);
  assert.equal((await update({ add: [link] })).tmuxLinks.length, 1);
  assert.equal((await row())?.tmuxLinkCount, 1);
  const { detail } = await get();
  // No node reports panes to this gateway, so it says it does not know.
  assert.deepEqual(
    detail.tmuxLinks?.map((item) => [item.label, item.liveness]),
    [['Metro', 'unknown']],
  );
  await update({ remove: [{ tmuxSession: 'metro', window: '0' }] });
  assert.equal((await row())?.tmuxLinkCount, 0);
});
