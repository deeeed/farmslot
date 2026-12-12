/**
 * Opens two large chats on one node together, again and again. The node's one gateway link carries
 * both pages, and must stay up. Then both chats answer while both are open. Isolated: its own gateway, node, native host
 * and homes, with a synthetic Claude peer; no model is called.
 *
 * node --import tsx scripts/runner-validation/gateway/node-link-large-chats.mts [evidence dir]
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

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
const machine = 'large-chats-node';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const evidence = path.resolve(process.argv[2] ?? path.join(tmpdir(), 'node-link-large-chats'));
await mkdir(evidence, { recursive: true });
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
const reaper = startReaper();
// The native host is detached from every group here, but its arguments name this fixture.
reaper.command(['pkill', '-KILL', '-f', fixture], { PATH: '/usr/bin:/bin' });
reaper.path(fixture);
/** The native host and supervisor that belong to this proof's private home alone. */
const hostPids = () =>
  execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(fixture) && /native\/(supervisor|host)/.test(line))
    .map((line) => Number(line.trim().split(' ')[0]));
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
  for (const pid of hostPids()) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      // It may have exited with its supervisor between the listing and now.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  // Their home goes next. If one stays, this throws and the reaper kills it.
  await poll('the native host to exit', async () => (hostPids().length ? undefined : true), 15_000);
  await rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  reaper.done();
});

let failure: unknown;
try {
  const { connection, port, token } = await startIsolatedStack(
    { root, evidence, env, fixture: farm, reaper },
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
  const live = chats.map((viewer) => {
    const seen = { deltas: 0, ended: [] as string[] };
    viewer.onEvent(({ event, payload }) => {
      if (event !== 'native.session.delta') return;
      const update = payload as NativeSessionDeltaPayload;
      if (update.kind === 'terminal') seen.ended.push(update.reason);
      else if (
        update.kind === 'delta' &&
        update.page.events.some((row) => row.type === 'text.delta')
      )
        seen.deltas += 1;
    });
    return seen;
  });
  let liveError: string | undefined;
  try {
    await Promise.all(chats.map((_, index) => open(index)));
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
      'live text in both chats',
      async () => live.every((seen) => seen.deltas || seen.ended.length) || undefined,
      15_000,
    );
  } catch (error) {
    // Kept in the evidence; the run fails on it below.
    liveError = (error as Error).message;
  }

  const log = await nodeLog();
  const drops = log.split('Disconnected from gateway').length - before;
  const smallestPages = pages.map((sizes) => Math.min(...sizes));
  const checks = {
    'the node link stayed up': drops === 0,
    'every chat opened': !refusals.length && pages.every((sizes) => sizes.length === ROUNDS + 1),
    'both chats were large on every open': smallestPages.every((size) => size > 600 * 1024),
    'both open chats kept receiving live text':
      !liveError && live.every((seen) => seen.deltas > 0 && !seen.ended.length),
  };
  const failed = Object.entries(checks).flatMap(([name, ok]) => (ok ? [] : [name]));
  const result = {
    pass: failed.length === 0,
    failed,
    drops,
    opened: pages.map((sizes) => sizes.length),
    smallestPages,
    live,
    liveError,
    refusals: [...new Set(refusals)],
    nodeCloses: [...new Set(log.match(/Disconnected from gateway.*/g) ?? [])],
  };
  await writeJson(path.join(evidence, 'result.json'), result);
  console.log(JSON.stringify(result));
  assert.deepEqual(failed, []);
} catch (error) {
  failure = error;
} finally {
  await cleanup();
}
if (failure) throw failure;
