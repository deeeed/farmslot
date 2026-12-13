/**
 * Opens two large chats on one node together, again and again. The node's one gateway link carries
 * both pages, and must stay up. Then both chats answer while both are open. Last, a viewer on a
 * stalled link opens a chat behind megabytes of other replies, and must keep its connection.
 * Isolated: its own gateway, node, native host and homes, with a synthetic Claude peer; no model
 * is called.
 *
 * node --import tsx scripts/runner-validation/gateway/node-link-large-chats.mts [evidence dir]
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GatewayClient, type GatewayConnection } from '../../../packages/cli/src/gateway-client.js';
import type {
  NativeSessionDeltaPayload,
  NativeSessionInfo,
  NativeSessionListResult,
} from '../../../packages/protocol/src/index.js';
import {
  cleanupOnExit,
  type IsolatedStackParts,
  linkCheckout,
  poll,
  startIsolatedStack,
  startReaper,
  startWorkspaceProcess,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mjs';

const ROUNDS = 20;
/** A gateway that hung up on slow viewers did so past this many waiting bytes. */
const OLD_SOCKET_LIMIT = 1024 * 1024;
const SLOW_READS = 8;
const machine = 'large-chats-node';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(process.argv[2] ?? path.join(tmpdir(), 'node-link-large-chats'));
await mkdir(output, { recursive: true });
// One directory per run, so a verdict can only be this run's own.
const evidence = await mkdtemp(path.join(output, 'run-'));
console.log(`evidence: ${evidence}`);
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'large-chats-')));
const farm = path.join(fixture, 'farm');
const work = path.join(fixture, 'work');
const bin = path.join(fixture, 'bin');
await linkCheckout(root, farm, 'Isolated large chat proof');
for (const directory of [bin, work, path.join(farm, 'projects'), path.join(farm, 'pool')])
  await mkdir(directory, { recursive: true });
execFileSync('git', ['init', '-q'], { cwd: work });
await copyFile(
  path.join(root, 'scripts/runner-validation/fixtures/native-stream-latency-claude.cjs'),
  path.join(bin, 'claude'),
);
await chmod(path.join(bin, 'claude'), 0o700);

const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    ['USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TSX_TSCONFIG_PATH'].map((name) => [
      name,
      process.env[name],
    ]),
  ),
  PATH: `${bin}${path.delimiter}${process.env.PATH}`,
  HOME: path.join(fixture, 'user-home'),
  CLAUDE_CONFIG_DIR: path.join(fixture, 'claude'),
  // 14 deltas of about 50 KB: each chat's first page is about 700 KB, under its own 832 KB bound.
  NATIVE_LATENCY_DELTAS: '14',
  NATIVE_LATENCY_PAD_BYTES: '50000',
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
await mkdir(env.HOME!, { recursive: true });
// Stops every process that names this fixture (supervisor, host and runner; all detached), and
// removes the fixture only once a process list shows none is left. Normal exit and the reaper run
// the same command. The path is matched as plain text, and passed in the environment so the
// command does not match itself.
const teardown = {
  argv: [
    '/bin/sh',
    '-c',
    `owned() {
  all=$(ps -axwwo pid=,command=) && [ -n "$all" ] || return 1
  printf '%s\\n' "$all" | awk 'index($0, ENVIRON["FIXTURE"]) { print $1 }'
}
signal=TERM
i=0
while :; do
  left=$(owned) || { echo 'cannot list processes' >&2; exit 1; }
  [ -z "$left" ] && break
  [ $i -ge 32 ] && { echo "still running:" $left >&2; exit 1; }
  # A failed kill means the process just exited; the next list decides.
  [ $i -eq 0 ] || [ $i -eq 20 ] && { kill -$signal $left 2>/dev/null; signal=KILL; }
  i=$((i + 1))
  sleep 0.25
done
rm -rf "$FIXTURE"`,
  ],
  env: { PATH: '/usr/bin:/bin', FIXTURE: fixture },
};
const reaper = startReaper();
reaper.command(teardown.argv, teardown.env);
const parts: IsolatedStackParts = {};
const sessions: string[] = [];
const viewers: GatewayConnection[] = [];
const cleanup = cleanupOnExit(async () => {
  for (const viewer of viewers) viewer.close();
  for (const sessionId of sessions)
    await parts.connection
      ?.call('native.session.close', { executionNodeId: machine, sessionId })
      .catch((error: unknown) => console.error('Session close failed', error));
  parts.connection?.close();
  await stopProcess(parts.node);
  await stopProcess(parts.gateway);
  execFileSync(teardown.argv[0], teardown.argv.slice(1), { env: teardown.env, stdio: 'pipe' });
  reaper.done();
});

/** Relays to the gateway; `hold` stops its replies from leaving, as a phone's slow link does. */
async function holdableLink(port: number) {
  const gatewaySides = new Set<net.Socket>();
  const server = net.createServer((viewer) => {
    const gateway = net.connect(port, '127.0.0.1');
    gatewaySides.add(gateway);
    for (const [from, to] of [
      [viewer, gateway],
      [gateway, viewer],
    ]) {
      from.pipe(to);
      from.on('error', () => to.destroy());
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hold: () => gatewaySides.forEach((side) => side.pause()),
    release: () => gatewaySides.forEach((side) => side.resume()),
    close: () => {
      gatewaySides.forEach((side) => side.destroy());
      server.close();
    },
  };
}

const backlogFile = path.join(evidence, 'gateway-backlog.jsonl');
const LARGE_REPLY = 500 * 1024;
interface BacklogEntry {
  socket: number;
  /** Bytes the gateway still held for this socket. */
  waiting: number;
  bytes?: number;
  response?: boolean;
  closed?: number | null;
}
/** What the gateway queued on the socket that has `replies` large replies and is not drained. */
async function stalledSocket(replies: number) {
  const text = await readFile(backlogFile, 'utf8');
  const entries = text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BacklogEntry);
  for (const socket of new Set(entries.map((entry) => entry.socket))) {
    const own = entries.filter((entry) => entry.socket === socket);
    const last = own.at(-1)!;
    const large = own.filter((entry) => entry.response && (entry.bytes ?? 0) > LARGE_REPLY).length;
    const closed = own.find((entry) => entry.closed !== undefined)?.closed;
    if (last.waiting > OLD_SOCKET_LIMIT && (large >= replies || closed !== undefined))
      return { waiting: last.waiting, closed };
  }
  return undefined;
}

const result: { failed: string[]; [detail: string]: unknown } = { failed: [] };
try {
  const { connection, port, token } = await startIsolatedStack(
    {
      root,
      evidence,
      env,
      fixture: farm,
      reaper,
      gatewayEnv: {
        FARMSLOT_WS_BACKLOG_PROBE: backlogFile,
        NODE_OPTIONS: `--import ${pathToFileURL(path.join(root, 'scripts/runner-validation/fixtures/ws-backlog-probe.mjs'))}`,
      },
    },
    parts,
  );
  const url = `ws://127.0.0.1:${port}`;
  const { principals } = await connection.call<{
    principals: Array<{ id: string; subject: { displayName: string } }>;
  }>('principal.list', {});
  const owner = principals.find((row) => row.subject.displayName === 'test-automation')?.id;
  assert.ok(owner, 'the proof identity exists');
  const { principal } = await connection.call<{ principal: { id: string } }>('principal.create', {
    subject: { type: 'node', machine, displayName: machine, nativeOwnerPrincipalId: owner },
    roles: [],
  });
  const { secret } = await connection.call<{ secret: string }>('credential.issue', {
    principalId: principal.id,
    displayName: machine,
  });
  const nodeRoot = path.join(fixture, 'node');
  await mkdir(nodeRoot, { recursive: true });
  parts.node = startWorkspaceProcess(
    {
      root,
      evidence,
      env: {
        ...env,
        FARMSLOT_ROOT: nodeRoot,
        FARMSLOT_HOME: path.join(nodeRoot, 'home'),
        FARMSLOT_NODE_TOKEN: secret,
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: owner,
        GATEWAY_URL: url,
        MACHINE_NAME: machine,
        SCREEN_CONTROL_SOCKET: path.join(fixture, 's.sock'),
      },
    },
    '@farmslot/node',
    'node.log',
  );
  reaper.group(parts.node.pid);
  await poll(
    'the node to serve native sessions',
    async () => {
      const list = await connection.call<NativeSessionListResult>('native.session.list', {});
      const unavailable = list.unavailableExecutionNodes ?? [];
      const registered = (await readFile(path.join(evidence, 'node.log'), 'utf8')).includes(
        'Registered with gateway',
      );
      return (registered && !unavailable.length) || undefined;
    },
    60_000,
  );
  for (const name of ['one', 'two']) {
    const { session } = await connection.call<{ session: NativeSessionInfo }>(
      'native.session.create',
      { executionNodeId: machine, runner: 'claude', cwd: work, name },
    );
    sessions.push(session.id);
    await connection.call('native.session.send', {
      executionNodeId: machine,
      sessionId: session.id,
      commandId: crypto.randomUUID(),
      text: 'Write a long answer.',
    });
  }
  await poll(
    'both chats to finish their answer',
    async () => {
      const { sessions: rows } = await connection.call<NativeSessionListResult>(
        'native.session.list',
        {},
      );
      const mine = rows.filter((row) => sessions.includes(row.id));
      return mine.every((row) => row.state === 'idle' && row.nativeSessionHasInput) || undefined;
    },
    60_000,
  );

  const nodeLog = async () => readFile(path.join(evidence, 'node.log'), 'utf8');
  const before = (await nodeLog()).split('Disconnected from gateway').length;
  const chats: GatewayConnection[] = [];
  for (const _ of sessions)
    chats.push(await new GatewayClient({ url, timeout: 30_000, credential: { token } }).connect());
  viewers.push(...chats);
  // Bytes of every page, per chat: one chat staying small would prove nothing.
  const pages: number[][] = sessions.map(() => []);
  const refusals: string[] = [];
  const open = async (index: number) => {
    const page = await chats[index].call<{ subscriptionId: string }>('native.session.subscribe', {
      executionNodeId: machine,
      sessionId: sessions[index],
    });
    pages[index].push(Buffer.byteLength(JSON.stringify(page)));
    return page.subscriptionId;
  };
  // Whether the second page is queued behind the first is a race, so the pair is opened many times.
  for (let round = 0; round < ROUNDS; round += 1)
    await Promise.all(
      chats.map(async (viewer, index) => {
        try {
          const subscriptionId = await open(index);
          await viewer.call('native.session.unsubscribe', { subscriptionId });
        } catch (error) {
          // What a viewer sees when the node closed the link; asserted empty below.
          refusals.push((error as Error).message);
          await delay(250);
        }
      }),
    );

  // Both stay open while both answer, so live text shares the link with two large chats.
  const live = chats.map(() => ({ subscriptionId: '', text: '', ended: [] as string[] }));
  for (const [index, viewer] of chats.entries())
    viewer.onEvent(({ event, payload }) => {
      const update = payload as NativeSessionDeltaPayload;
      if (event !== 'native.session.delta' || update.subscriptionId !== live[index].subscriptionId)
        return;
      if (update.kind === 'terminal') live[index].ended.push(update.reason);
      else if (update.kind === 'delta')
        for (const row of update.page.events)
          if (row.type === 'text.delta') live[index].text += row.text;
    });
  // A [short] answer is two lines, and both must arrive.
  const answered = ({ text }: { text: string }) => /line 0 of/.test(text) && /line 1 of/.test(text);
  let liveError: string | undefined;
  try {
    await Promise.all(
      live.map(async (seen, index) => {
        seen.subscriptionId = await open(index);
      }),
    );
    await Promise.all(
      sessions.map((sessionId) =>
        connection.call('native.session.send', {
          executionNodeId: machine,
          sessionId,
          commandId: crypto.randomUUID(),
          text: 'Another [short] answer.',
        }),
      ),
    );
    await poll(
      'the whole live answer in both chats',
      async () => live.every((seen) => answered(seen) || seen.ended.length) || undefined,
      15_000,
    );
  } catch (error) {
    // Kept in the evidence; the run fails on it below.
    liveError = (error as Error).message;
  }

  // A phone rereads its lists while it reopens a chat, so that chat waits behind them.
  const link = await holdableLink(port);
  const slow = {
    bytes: 0,
    text: '',
    ended: [] as string[],
    error: '',
    waitingAtOpen: 0,
    closedWith: undefined as number | null | undefined,
  };
  try {
    const viewer = await new GatewayClient({
      url: link.url,
      timeout: 20_000,
      credential: { token },
    }).connect();
    viewers.push(viewer);
    viewer.onEvent(({ event, payload }) => {
      const update = payload as NativeSessionDeltaPayload;
      if (event !== 'native.session.delta') return;
      if (update.kind === 'terminal') slow.ended.push(update.reason);
      else if (update.kind === 'delta')
        for (const row of update.page.events) if (row.type === 'text.delta') slow.text += row.text;
    });
    const params = { executionNodeId: machine, sessionId: sessions[0] };
    // Reads on earlier sockets are drained, so only this viewer can be stalled.
    link.hold();
    const others = Promise.all(
      Array.from({ length: SLOW_READS }, () => viewer.call('native.session.read', params)),
    );
    const settling = [Promise.allSettled([others])];
    const queued = await poll(
      'the gateway to hold every read for the stalled viewer',
      () => stalledSocket(SLOW_READS),
      15_000,
    );
    slow.waitingAtOpen = queued.waiting;
    const chat = viewer.call('native.session.subscribe', params);
    // Both settle below; a closed connection rejects them while the link is still held.
    settling.push(Promise.allSettled([chat]));
    const answeredOpen = await poll(
      'the gateway to answer the open, or hang up',
      () => stalledSocket(SLOW_READS + 1),
      15_000,
    );
    slow.closedWith = answeredOpen.closed;
    link.release();
    await Promise.all(settling);
    slow.bytes = Buffer.byteLength(JSON.stringify([await others, await chat]));
    await connection.call('native.session.send', {
      ...params,
      commandId: crypto.randomUUID(),
      text: 'One more [short] answer.',
    });
    await poll(
      'the live answer behind the slow link',
      async () => answered(slow) || slow.ended.length > 0 || undefined,
      15_000,
    );
  } catch (error) {
    slow.error = (error as Error).message;
  } finally {
    link.close();
  }

  const log = await nodeLog();
  const drops = log.split('Disconnected from gateway').length - before;
  const smallestPages = pages.map((sizes) => Math.min(...sizes));
  const checks = {
    'the node link stayed up': drops === 0,
    'every chat opened': !refusals.length && pages.every((sizes) => sizes.length === ROUNDS + 1),
    'both chats were large on every open': smallestPages.every((size) => size > 600 * 1024),
    'both open chats received their whole live answer':
      !liveError && live.every((seen) => answered(seen) && !seen.ended.length),
    'the stalled viewer opened its chat behind more than the old limit':
      slow.waitingAtOpen > OLD_SOCKET_LIMIT,
    'a viewer on a slow link kept its connection and its chat':
      !slow.error && slow.bytes > 4 * 1024 * 1024 && answered(slow) && !slow.ended.length,
  };
  result.failed.push(...Object.entries(checks).flatMap(([name, ok]) => (ok ? [] : [name])));
  Object.assign(result, {
    drops,
    opened: pages.map((sizes) => sizes.length),
    smallestPages,
    live: live.map(({ text, ended }) => ({ bytes: text.length, ended })),
    liveError,
    slow: { ...slow, text: slow.text.length },
    refusals: [...new Set(refusals)],
    nodeCloses: [...new Set(log.match(/Disconnected from gateway.*/g) ?? [])],
  });
} catch (error) {
  result.failed.push(`the proof stopped early: ${String(error)}`);
}
try {
  await cleanup();
} catch (error) {
  result.failed.push(`teardown: ${String(error)}`);
}
// Written last, so a saved pass covers the teardown too.
const verdict = { pass: result.failed.length === 0, ...result };
await writeJson(path.join(evidence, 'result.json'), verdict);
console.log(JSON.stringify(verdict));
assert.deepEqual(result.failed, []);
