/**
 * What a remote client pays for the four things it does most, through the real gateway, native host
 * and permessage-deflate. A failure here means a change made phones slower on a weak network: find
 * the frame that grew before raising a ceiling. Bytes and frames only, never milliseconds.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  Events,
  type GatewayAuthConnectResult,
  Methods,
  NativeConversationLeanReader,
  type NativeConversationUpdate,
  type NativeConversationWirePayload,
  type NativeSessionInfo,
  type NativeSessionSubscribeResult,
  type Run,
} from '@farmslot/protocol';

import { type MeteredSocket, openMeteredSocket } from './wire-meter.test-support.js';

const TURNS = 150;
const SEEDED_RUNS = 40;

/** About 15% above what was measured. Lower them when a change makes a scenario cheaper. */
const BUDGET = {
  S1: { wire: 7_000, json: 107_000, frames: 6 },
  S2: { wire: 29_300, json: 133_000, frames: 1 },
  S3: { wire: 31_000, json: 112_000, frames: 40 },
  S4: { wire: 21_800, json: 180_000, frames: 1 },
};

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'wire-budget-')));
for (const directory of ['scripts', 'services/gateway', 'pool', 'projects', 'bin', 'claude', 'cwd'])
  fs.mkdirSync(path.join(root, directory), { recursive: true });
fs.mkdirSync(path.join(root, 'packages/agent-runtime'), { recursive: true });
fs.symlinkSync(
  path.join(repo, 'packages/agent-runtime/scripts'),
  path.join(root, 'packages/agent-runtime/scripts'),
);
fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Wire budget fixture\n');
fs.writeFileSync(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
fs.writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
fs.writeFileSync(
  path.join(root, 'pool/local.json'),
  JSON.stringify({ machine: 'local', project: 'wire', host: 'localhost', slots: [] }),
);
fs.copyFileSync(
  path.join(repo, 'scripts/runner-validation/fixtures/wire-budget-claude.cjs'),
  path.join(root, 'bin/claude'),
);
fs.chmodSync(path.join(root, 'bin/claude'), 0o700);
// The native host syncs every event to disk, which is most of the time 150 turns take. This journal
// is thrown away, so its host skips the sync and changes nothing else.
fs.writeFileSync(
  path.join(root, 'skip-fsync.cjs'),
  "require('node:fs').fsyncSync = () => {};\nrequire('node:module').syncBuiltinESMExports();\n",
);
Object.assign(process.env, {
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require=${path.join(root, 'skip-fsync.cjs')}`,
  PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  WIRE_BUDGET_DIR: root,
  FARMSLOT_ROOT: root,
  FARMSLOT_HOME: path.join(root, 'home'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_DISABLE_ORCHESTRATION: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  SCREEN_CONTROL_SOCKET: path.join(root, 'screen.sock'),
});
delete process.env.CODEX_LB_API_KEY;

const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');
const { createRun, updateRun } = await import('../runs/store.js');
const { NativeSessionClient } = await import('@farmslot/agent-runtime/native/client');

const until = async (check: () => boolean, label: string) => {
  const end = Date.now() + 20_000;
  while (!check()) {
    assert(Date.now() < end, `Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** The private native host, found by its lock under this root; it outlives this process otherwise. */
async function stopHost() {
  const lock = path.join(root, 'native/lock/owner.json');
  if (!fs.existsSync(lock)) return;
  const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid: number };
  const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  assert(command.includes(path.join(root, 'native')), 'The lock names another process');
  process.kill(pid, 'SIGTERM');
  await until(() => !fs.existsSync(path.join(root, 'native/lock')), 'native host cleanup');
}

const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: process.env.FARMSLOT_HOME });
const roles = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
const host = auth.writer.createPrincipal({ type: 'service', displayName: 'Host' }, roles, 'host');
const person = auth.writer.createPrincipal(
  { type: 'person', displayName: 'Operator' },
  roles,
  'operator',
);
process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = host.id;
const credential = auth.writer.issueCredential(person.id, 'Wire budget');
const { accessToken } = await auth.writer.exchangePersonCredential(credential.secret, {
  deviceName: 'Wire budget',
  deviceKind: 'companion',
});
const http = createServer();
const wss = createWebSocketServer(http, auth);
after(async () => {
  for (const socket of wss.clients) socket.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => http.close(resolve));
  await stopHost();
  fs.rmSync(root, { recursive: true, force: true });
});
await new NativeSessionClient(path.join(root, 'native')).warm();
await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
const address = http.address();
assert(address && typeof address === 'object');
const url = `ws://127.0.0.1:${address.port}/ws`;

async function signIn(remote = true): Promise<MeteredSocket> {
  const socket = await openMeteredSocket(url, remote);
  assert.equal(socket.negotiated.includes('permessage-deflate'), remote);
  // The last frame of a sign-in. Counting from its reply would sometimes include this one.
  const hello = new Promise<void>((resolve) =>
    socket.events.add((event) => event === Events.HELLO && resolve()),
  );
  await socket.ok<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
    clientKind: 'companion',
    token: accessToken,
  });
  await hello;
  return socket;
}

type Used = ReturnType<MeteredSocket['take']>;
function withinBudget(name: keyof typeof BUDGET, used: Used) {
  console.log(`[wire-budget] ${name} ${JSON.stringify(used)}`);
  assert.equal(used.uncompressed, 0, `${name}: every frame is compressed`);
  for (const [field, ceiling] of Object.entries(BUDGET[name]))
    assert.ok(
      used[field as keyof Used] <= ceiling,
      `${name} ${field}: ${used[field as keyof Used]} is over the ceiling of ${ceiling}`,
    );
}

const prose = (index: number) => `Wire budget run ${index} detail paragraph. `.repeat(900);
for (let index = 1; index <= SEEDED_RUNS; index++) {
  const run = createRun({
    flowType: 'fix-bug',
    project: 'wire',
    ticketOrPr: `WIRE-${index}`,
    mode: 'interactive',
  });
  updateRun(run.id, {
    status: 'monitoring',
    summary: `Wire budget run #${index}`,
    taskNote: prose(index),
    steps: [{ name: 'work', status: 'done', detail: prose(index) }] as Run['steps'],
  });
}

// On this machine, so seeding 150 turns does not wait for 150 remote delivery windows.
const operator = await signIn(false);
const { session } = await operator.ok<{ session: NativeSessionInfo }>(
  Methods.NATIVE_SESSION_CREATE,
  {
    runner: 'claude',
    model: 'haiku',
    cwd: path.join(root, 'cwd'),
    executionNodeId: 'local',
    mode: 'default',
    approvalMode: 'ask',
  },
);
const target = { sessionId: session.id, executionNodeId: 'local' };

/** Follows the conversation as a client does: the held cursor, and how many turns have completed. */
async function follow(socket: MeteredSocket, afterCursor?: unknown) {
  const view = { sequence: 0, completed: 0 };
  let id = '';
  const early: NativeConversationWirePayload[] = [];
  const reader = new NativeConversationLeanReader();
  const apply = (frame: NativeConversationWirePayload) => {
    const update: NativeConversationUpdate = reader.read(frame);
    assert(update.kind !== 'terminal', `The conversation ended: ${JSON.stringify(update)}`);
    view.sequence = update.cursor.sequence;
    const page = update.kind === 'reset' ? update.snapshot : update.page;
    view.completed += page.events.filter(({ type }) => type === 'turn.completed').length;
  };
  socket.events.add((event, payload) => {
    if (event !== Events.NATIVE_SESSION_DELTA) return;
    const update = payload as NativeConversationWirePayload;
    if (!id) early.push(update);
    else if (update.subscriptionId === id) apply(update);
  });
  const reply = await socket.ok<NativeSessionSubscribeResult>(Methods.NATIVE_SESSION_SUBSCRIBE, {
    ...target,
    leanDeltas: true,
    ...(afterCursor ? { after: afterCursor } : {}),
  });
  id = reply.subscriptionId;
  apply(reply);
  for (const update of early) apply(update);
  return { view, reply, id };
}
const { view: progress, id: operatorView } = await follow(operator);
const send = (text: string) =>
  operator.ok(Methods.NATIVE_SESSION_SEND, { ...target, commandId: randomUUID(), text });

test('remote clients stay within the committed wire budget', { timeout: 60_000 }, async (t) => {
  const started = Date.now();
  for (let turn = 0; turn < TURNS; turn++) {
    await send(`[seed ${turn}] Please update module ${turn} and run the tests.`);
    await until(() => progress.completed > turn, `seed turn ${turn}`);
  }
  t.diagnostic(`seeded ${TURNS} turns in ${Date.now() - started} ms`);

  await t.test('S1: cold boot and session list', async () => {
    const phone = await signIn();
    const observed = { resourceRead: { version: 1 } };
    for (const [method, params] of [
      [Methods.RUN_LIST, { active: true, view: 'summary' }],
      [Methods.RUN_LIST, { sort: 'newest', limit: 80, view: 'summary' }],
      [Methods.DECISION_LIST, {}],
      [Methods.NATIVE_SESSION_LIST, {}],
    ] as const) {
      const reply = await phone.call(method, params, observed);
      assert.equal(reply.ok, true, `${method}: ${JSON.stringify(reply.error)}`);
      if (method === Methods.RUN_LIST)
        assert.equal((reply.payload as { runs: unknown[] }).runs.length, SEEDED_RUNS);
    }
    withinBudget('S1', phone.take());
    await phone.drop();
  });

  await t.test('S2: open a 150-turn conversation', async () => {
    const phone = await signIn();
    phone.take();
    const { reply } = await follow(phone);
    assert(reply.kind === 'reset');
    assert.ok(reply.snapshot.truncated && reply.snapshot.historyBefore > 0);
    assert.equal(reply.snapshot.events[0]!.sequence, reply.snapshot.historyBefore + 1);
    assert.match(reply.snapshot.openingPrompt?.text ?? '', /\[seed 0\]/);
    withinBudget('S2', phone.take());
    await phone.drop();
  });

  await t.test('S3: a turn of 2,000 tokens and 10 tools', async () => {
    const phone = await signIn();
    const { view } = await follow(phone);
    phone.take();
    const [from, turns] = [view.sequence, progress.completed];
    await send('[stream]');
    await until(() => progress.completed > turns, 'the streamed turn');
    await until(() => view.sequence >= progress.sequence, 'the phone to catch up');
    assert.ok(view.sequence - from >= 100, 'the turn streamed as many small events');
    withinBudget('S3', phone.take());
    await phone.drop();
  });

  await t.test('S4: a mid-stream drop resumes from the cursor', async () => {
    const phone = await signIn();
    const { view, reply: opened } = await follow(phone);
    assert(opened.kind !== 'terminal');
    // The phone is the only viewer, as it usually is: nobody else keeps the gateway's copy alive.
    await operator.ok(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId: operatorView });
    const journalEnd = async (after: number) => {
      const params = { ...target, after, limit: 500 };
      return (await operator.ok<{ cursor: number }>(Methods.NATIVE_SESSION_READ, params)).cursor;
    };
    const from = view.sequence;
    await send('[drop]');
    await until(() => view.sequence >= from + 10, 'the turn to stream');
    await phone.drop();
    const held = view.sequence;
    fs.writeFileSync(path.join(root, 'dropped'), '');
    await until(() => fs.existsSync(path.join(root, 'missed')), 'the turn to go on without it');
    // The turn now waits for the phone, so what it missed stops growing.
    // The turn now waits for the phone, so what it missed stops growing.
    let end = held;
    for (let quietChecks = 0; quietChecks < 5; ) {
      const next = await journalEnd(end);
      quietChecks = next === end ? quietChecks + 1 : 0;
      end = next;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(end - held > 200, 'more events than the old 128-event replay held');

    const back = await signIn();
    back.take();
    const { view: resumed, reply } = await follow(back, { ...opened.cursor, sequence: held });
    const used = back.take();
    assert.equal(reply.kind, 'replay', 'a resume never falls back to a snapshot');
    assert(reply.kind === 'replay');
    const duplicates = reply.page.events.filter(({ sequence }) => sequence <= held);
    assert.equal(
      duplicates.length ? Buffer.byteLength(JSON.stringify(duplicates)) : 0,
      0,
      'duplicate event JSON bytes',
    );
    assert.deepEqual(
      reply.page.events.map(({ sequence }) => sequence),
      Array.from({ length: reply.cursor.sequence - held }, (_, index) => held + 1 + index),
      'every missed event, once',
    );
    withinBudget('S4', used);
    fs.writeFileSync(path.join(root, 'resumed'), '');
    await until(() => resumed.completed > 0, 'the phone to follow the resumed turn live');
    await back.drop();
  });
});
