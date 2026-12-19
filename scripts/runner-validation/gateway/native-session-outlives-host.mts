#!/usr/bin/env tsx
// Live proof that a chat session on a node outlives its native host. One Claude session, on a
// stand-in peer, keeps its ID and takes input again after each way its host can go away:
//   1. a version skew: the node restarts on another login environment while a turn runs, and the
//      stale host retires on its own once the turn ends;
//   2. SIGTERM while the session is idle, with a message sent straight after it;
//   3. SIGTERM in the middle of a turn;
//   4. a kill of the supervisor alone, whose host and runner live on, and then of supervisor and
//      host: nobody reads the session in between, and the next message brings it back.
// A session whose runner died is then closed: it ends `closed` with the time in `closedAt`, keeps
// its failure, and reads the same on the next host.
// Real gateway, node, supervisor and host processes on an isolated fixture; no provider is called.
//
// Run: node --import tsx scripts/runner-validation/gateway/native-session-outlives-host.mts [evidence-dir]
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  NativeSessionInfo,
  NativeSessionReadResult,
  NativeSessionSendResult,
} from '../../../packages/protocol/src/index.js';
import { PIPE_PROJECT, projectPacks, SEED, slotCli } from '../canary/fixtures.mjs';
import { alive, cleanupOnExit, poll, startReaper } from '../lib/isolated-stack.mjs';
import {
  nativeHostBack,
  type NativeHostProcesses,
  nativeHostStopped,
  runningNativeHost,
} from '../lib/native-host-process.mjs';
import { startRemoteNodeStack } from '../lib/remote-node-stack.mjs';

const root = process.cwd();
const evidence = path.resolve(process.argv[2] ?? `temp/native-session-outlives-host/${Date.now()}`);
await mkdir(evidence, { recursive: true });
const log = async (event: string, detail?: Record<string, unknown>) => {
  const row = { at: new Date().toISOString(), event, ...detail };
  await appendFile(path.join(evidence, 'proof.jsonl'), JSON.stringify(row) + '\n');
  console.log(event, detail ? JSON.stringify(detail) : '');
};

// Native stream-json peer. Records each launch and message; a message starting with "hold" keeps
// its turn open until the `release` file exists.
const fakeNativeClaude = (holds: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) { console.log('2.1.269'); process.exit(0); }
if (process.argv.includes('auth')) { console.log(JSON.stringify({ loggedIn: true, authMethod: 'api_key' })); process.exit(0); }
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const resumed = process.argv.includes('--resume');
const conversation = resumed ? arg('--resume') : arg('--session-id');
const file = (name) => ${JSON.stringify(holds)} + '/' + name;
const record = (row) => fs.appendFileSync(file('peer.jsonl'), JSON.stringify({ pid: process.pid, conversation, ...row }) + '\\n');
const send = (m) => process.stdout.write(JSON.stringify({ ...m, session_id: conversation }) + '\\n');
record({ launch: resumed ? 'resume' : 'new' });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } });
    if (m.request.subtype === 'initialize') send({ type: 'system', subtype: 'init' });
  }
  if (m.type !== 'user') return;
  const content = m.message.content;
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  record({ text });
  send({ type: 'user', message: m.message });
  send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'heard ' + text } } });
  send({ type: 'assistant', message: { id: 'answer-' + Date.now(), role: 'assistant', content: [{ type: 'text', text: 'heard ' + text }] } });
  const done = () => {
    if (text.startsWith('hold') && !fs.existsSync(file('release'))) return setTimeout(done, 100);
    send({ type: 'result', subtype: 'success', is_error: false });
  };
  setTimeout(done, 100);
});
process.on('SIGTERM', () => process.exit(143));
`;

const reaper = startReaper();
let stopStack: (() => Promise<string[]>) | undefined;
const result: Record<string, unknown> = { pass: false };
const cleanup = cleanupOnExit(async () => {
  const errors = (await stopStack?.()) ?? [];
  if (!errors.length) reaper.done();
  result.cleanupErrors = errors;
  await writeFile(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2));
});

const machine = 'outlive-node';
/** Part of the runtime environment a host is compared on, so a new value makes it stale. */
const nodeEnv: NodeJS.ProcessEnv = { CLAUDE_PROOF_LOGIN: 'one' };

try {
  const slotId = `${PIPE_PROJECT}-1`;
  const stack = await startRemoteNodeStack({
    root,
    evidence,
    machine,
    slots: [slotId],
    projects: (holds) => projectPacks(holds).filter((pack) => pack.name === PIPE_PROJECT),
    seeds: { [PIPE_PROJECT]: SEED },
    slotFiles: slotCli(root),
    binFiles: (holds) => ({ claude: fakeNativeClaude(holds) }),
    cliSnapshots: path.join(evidence, 'cli-snapshots'),
    ownerTag: 'session-outlives-host',
    nodeEnv,
    reaper,
    onCleanup: (stop) => {
      stopStack = stop;
    },
    log,
  });
  const native = path.join(stack.fixture, 'node-home/native-sessions/nodes', machine);
  const peer = () =>
    readFileSync(path.join(stack.holds, 'peer.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (row) =>
          JSON.parse(row) as { pid: number; launch?: string; text?: string; conversation: string },
      );

  const { session: created } = await stack.call<{ session: NativeSessionInfo }>(
    'native.session.create',
    { executionNodeId: machine, runner: 'claude', cwd: stack.slotRepo(slotId) },
  );
  const target = { executionNodeId: machine, sessionId: created.id };
  const readPage = async () => {
    const page = await stack.call<NativeSessionReadResult>('native.session.read', {
      ...target,
      limit: 500,
    });
    await writeFile(path.join(evidence, 'session-latest.json'), JSON.stringify(page, null, 2));
    return page;
  };
  const read = async () => (await readPage()).session;
  const untilState = (state: NativeSessionInfo['state'], budgetMs = 30_000) =>
    poll(
      `the session to be ${state}`,
      async () => {
        const session = await read();
        return session.state === state ? session : undefined;
      },
      budgetMs,
    );
  const send = async (text: string) => {
    const started = Date.now();
    const sent = await stack.call<NativeSessionSendResult>('native.session.send', {
      ...target,
      commandId: text.replaceAll(' ', '-'),
      text,
    });
    return { state: sent.state, seconds: (Date.now() - started) / 1000 };
  };
  const host = () => {
    const found = runningNativeHost(native);
    assert(found, 'the node host runs');
    return found;
  };
  /** The same conversation, on another host and a new runner, answered `text`. */
  const answered = async (step: string, previous: NativeHostProcesses, text: string) => {
    await poll(
      `the reply to "${text}"`,
      async () => {
        const { events } = await readPage();
        return events.some((event) => event.text === `heard ${text}`) || undefined;
      },
      30_000,
    );
    const session = await untilState('idle');
    assert.equal(session.nativeSessionId, created.nativeSessionId, 'the same conversation');
    assert.notEqual(host().supervisor, previous.supervisor, 'another host');
    assert.equal(peer().filter((row) => row.text === text).length, 1, `one delivery of ${text}`);
    const detail = { state: session.state, generation: session.generation, host: host() };
    result[step] = detail;
    await log(step, detail);
  };

  await log('sent to a running host', await send('first'));
  await untilState('idle');

  // 1. Version skew while a turn runs; the stale host retires by itself once the turn ends.
  const first = host();
  await send('hold through the skew');
  await untilState('running');
  nodeEnv.CLAUDE_PROOF_LOGIN = 'two';
  await stack.restartNode(async () => undefined);
  await poll(
    'the busy session to be readable on its stale host',
    async () =>
      read().then(
        (session) => (session.state === 'running' ? true : undefined),
        () => undefined,
      ),
    60_000,
  );
  assert.equal(host().supervisor, first.supervisor, 'a busy host is kept');
  writeFileSync(path.join(stack.holds, 'release'), '');
  const released = Date.now();
  // Every read from here on must answer, also while the host is being replaced.
  const failedReads: string[] = [];
  let reads = 0;
  const second = await poll(
    'the stale host to be replaced',
    async () => {
      reads += 1;
      await read().catch((error: Error) => failedReads.push(error.message));
      const found = runningNativeHost(native);
      return found && found.supervisor !== first.supervisor ? found : undefined;
    },
    90_000,
  );
  await log('stale host retired and replaced', {
    seconds: Math.round((Date.now() - released) / 1000),
    reads,
    failedReads,
  });
  result.skewReads = { reads, failedReads };
  assert.deepEqual(failedReads, [], 'the session stayed readable');
  await send('after the skew');
  await answered('after a version skew', first, 'after the skew');

  // 2. A signal to an idle host; the message is sent before any new host can be up.
  process.kill(second.supervisor, 'SIGTERM');
  await nativeHostStopped(second);
  // A viewer opens its stream again as soon as the old one ends.
  const viewer = stack.call<{ subscriptionId: string }>('native.session.subscribe', target);
  const afterSignal = await send('after the signal');
  await log('sent straight after the signal', afterSignal);
  assert.ok((await viewer).subscriptionId, 'the viewer is back');
  await answered('after a signal while idle', second, 'after the signal');

  // 3. A signal in the middle of a turn.
  const third = host();
  rmSync(path.join(stack.holds, 'release'));
  await send('hold through the signal');
  await untilState('running');
  process.kill(third.supervisor, 'SIGTERM');
  await nativeHostStopped(third);
  await nativeHostBack(native, third, Date.now());
  await untilState('idle');
  await send('after the cut-off turn');
  await answered('after a signal mid-turn', third, 'after the cut-off turn');
  assert.equal(
    peer().filter((row) => row.text === 'hold through the signal').length,
    1,
    'the cut-off message is not sent twice',
  );

  // 4. Kills: nothing resumes by itself, the next message does it, also after a second one.
  const fourth = host();
  process.kill(fourth.supervisor, 'SIGKILL');
  const fifth = await nativeHostBack(native, fourth, Date.now());
  assert.ok(!alive(fourth.host), 'the orphaned host was stopped');
  await log('back after its supervisor alone was killed', { ...fifth });
  result.afterSupervisorKill = fifth;
  process.kill(fifth.supervisor, 'SIGKILL');
  process.kill(fifth.host, 'SIGKILL');
  await nativeHostStopped(fifth);
  await nativeHostBack(native, fifth, Date.now());
  const killed = await read();
  assert.equal(killed.state, 'closed', 'a crash leaves the idle session for its next message');
  await log('sent after both kills', await send('after the kills'));
  await answered('after two kills', fifth, 'after the kills');

  assert.equal(peer().filter((row) => row.launch === 'new').length, 1, 'one new conversation');

  // 5. Closing a session whose runner already died.
  const runner = peer().at(-1)!;
  assert(alive(runner.pid), 'the session runs on its stand-in peer');
  process.kill(runner.pid, 'SIGKILL');
  const failed = await untilState('failed');
  assert.equal(failed.closedAt, undefined, 'a failed session is not closed yet');
  const closedFrom = Date.now();
  await stack.call('native.session.close', target);
  const closed = await read();
  assert.equal(closed.state, 'closed');
  assert.ok(closed.closedAt && Date.parse(closed.closedAt) >= closedFrom, 'it has its close time');
  assert.equal(closed.error, failed.error, 'the failure stays on record');
  const sixth = host();
  process.kill(sixth.supervisor, 'SIGTERM');
  await nativeHostStopped(sixth);
  await nativeHostBack(native, sixth, Date.now());
  const { state, closedAt } = await read();
  assert.deepEqual({ state, closedAt }, { state: 'closed', closedAt: closed.closedAt });
  result.closedAfterFailure = { failed: failed.error, state, closedAt };
  await log('closed a failed session', { failed: failed.error, state, closedAt });
  result.launches = peer().filter((row) => row.launch).length;
  result.pass = true;
} catch (error) {
  result.failure = String(error);
  throw error;
} finally {
  await cleanup();
  console.log(JSON.stringify(result));
}
assert.deepEqual(result.cleanupErrors, []);
