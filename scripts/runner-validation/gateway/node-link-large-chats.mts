/**
 * Two large chats on one node, opened together and reopened whenever they end, as a UI does. The
 * node's gateway link carries both, and must stay up. Isolated: its own gateway, node, native host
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

const WATCH_MS = 10_000;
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
reaper.path(fixture);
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
  // The detached native host belongs to this proof's private home alone.
  const hosts = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(fixture) && /native\/(supervisor|host)/.test(line));
  for (const line of hosts) {
    try {
      process.kill(Number(line.trim().split(' ')[0]), 'SIGTERM');
    } catch (error) {
      // It may have exited with its supervisor between the listing and now.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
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
  const pages: number[] = [];
  const opens = [0, 0];
  const stop = Date.now() + WATCH_MS;
  await Promise.all(
    sessions.map(async (sessionId, index) => {
      let ended: (() => void) | undefined;
      let mine: string | undefined;
      const viewer = await new GatewayClient({
        url,
        timeout: 30_000,
        credential: { token },
      }).connect();
      viewer.onEvent((frame) => {
        const payload = frame.payload as NativeSessionDeltaPayload;
        if (
          frame.event === 'native.session.delta' &&
          payload.subscriptionId === mine &&
          payload.kind === 'terminal'
        )
          ended?.();
      });
      viewers.push(viewer);
      while (Date.now() < stop) {
        const over = new Promise<void>((resolve) => (ended = resolve));
        try {
          const page = await viewer.call<{ subscriptionId: string }>('native.session.subscribe', {
            executionNodeId: machine,
            sessionId,
          });
          mine = page.subscriptionId;
          opens[index] += 1;
          pages.push(Buffer.byteLength(JSON.stringify(page)));
        } catch (error) {
          // What the loop looks like from a viewer: the node is gone, so try again.
          console.log(`chat ${index + 1}: ${(error as Error).message}`);
          await delay(250);
          continue;
        }
        await Promise.race([over, delay(Math.max(0, stop - Date.now()))]);
      }
    }),
  );
  const log = await nodeLog();
  const drops = log.split('Disconnected from gateway').length - before;
  const result = {
    pass: drops === 0 && opens.every((count) => count === 1),
    drops,
    opens,
    largestPage: Math.max(0, ...pages),
    nodeCloses: [...new Set(log.match(/Disconnected from gateway.*/g) ?? [])],
  };
  await writeJson(path.join(evidence, 'result.json'), result);
  console.log(JSON.stringify(result));
  assert.equal(drops, 0, 'the node link stayed up');
  assert.deepEqual(opens, [1, 1], 'each chat opened once and stayed open');
  assert.ok(result.largestPage > 600 * 1024, 'the chats are large enough to prove it');
} catch (error) {
  failure = error;
} finally {
  await cleanup();
}
if (failure) throw failure;
