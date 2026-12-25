/**
 * Reads the session list through the real shared cache on a slow link, and checks after every change
 * that what the cache holds equals the whole list a plain read returns. Two people with different
 * machines read one gateway. Their links drop, also in the middle of a reply, a node leaves and
 * returns, one person gains and loses sight of the other's sessions, and the gateway restarts.
 * Isolated: its own gateway, two nodes and seeded ended sessions; no runner or model is started.
 *
 * node --import tsx scripts/runner-validation/gateway/session-list-delta.mts [evidence dir]
 * SESSION_LIST_ROWS sets the list size, SESSION_LIST_MBITS the link speed.
 * SESSION_LIST_GATEWAY_ROOT runs the gateway from another checkout, for one that ignores `since`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GatewayClient } from '../../../packages/cli/src/gateway-client.js';
import { parsePersonSessionGrant } from '../../../packages/protocol/src/index.js';
import type {
  NativeSessionListReply,
  NativeSessionListResult,
} from '../../../packages/protocol/src/index.js';
import {
  cleanupOnExit,
  connectGateway,
  type IsolatedStackParts,
  linkCheckout,
  poll,
  startIsolatedStack,
  startReaper,
  startWorkspaceProcess,
  stopProcess,
  writeJson,
} from '../lib/isolated-stack.mjs';
import { nativeHostStopped, runningNativeHost } from '../lib/native-host-process.mjs';

import { closers, LIST, MBITS, openApp } from './session-list-delta/app.mjs';

const ROWS = Number(process.env.SESSION_LIST_ROWS ?? 730);
const root = fileURLToPath(new URL('../../../', import.meta.url));
const gatewayRoot = path.resolve(process.env.SESSION_LIST_GATEWAY_ROOT ?? root);
const sendsDeltas = gatewayRoot === path.resolve(root);
const output = path.resolve(process.argv[2] ?? path.join(tmpdir(), 'session-list-delta'));
await mkdir(output, { recursive: true });
const evidence = await mkdtemp(path.join(output, 'run-'));
console.log(`evidence: ${evidence}`);
const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'list-delta-')));
const farm = path.join(fixture, 'farm');
await linkCheckout(gatewayRoot, farm, 'Isolated session list proof');
for (const directory of ['projects', 'pool'])
  await mkdir(path.join(farm, directory), { recursive: true });
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    ['USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'PATH'].map((name) => [name, process.env[name]]),
  ),
  HOME: path.join(fixture, 'user-home'),
  COREPACK_HOME: process.env.COREPACK_HOME ?? path.join(homedir(), '.cache/node/corepack'),
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
await mkdir(env.HOME!, { recursive: true });

const reaper = startReaper();
reaper.path(fixture);
const parts: IsolatedStackParts = {};
const nodes = new Map<string, ReturnType<typeof startWorkspaceProcess>>();
const nativeHome = (machine: string) =>
  path.join(fixture, machine, 'home/native-sessions/nodes', machine);
/** A node's host outlives the node. Only one that runs on this fixture's home is stopped. */
async function stopHost(machine: string) {
  const host = runningNativeHost(nativeHome(machine));
  if (!host) return;
  process.kill(host.supervisor, 'SIGTERM');
  await nativeHostStopped(host);
}
const cleanup = cleanupOnExit(async () => {
  for (const close of closers) await close();
  parts.connection?.close();
  for (const node of nodes.values()) await stopProcess(node);
  await stopProcess(parts.gateway);
  for (const machine of nodes.keys()) await stopHost(machine);
  await rm(fixture, { recursive: true, force: true });
  reaper.done();
});

/** Ended sessions as a native host leaves them on disk, about 1.8 KB a listed row. */
async function seed(machine: string, owner: string, count: number): Promise<string[]> {
  const host = nativeHome(machine);
  const directory = path.join(host, 'sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A home with a host log had a host before, so the node starts it again.
  await writeFile(path.join(host, 'host.log'), '', { mode: 0o600 });
  const ids = Array.from({ length: count }, () => randomUUID());
  for (const [index, id] of ids.entries()) {
    const info = {
      id,
      generation: randomUUID(),
      hostPid: 1,
      runner: 'claude',
      nativeSessionId: randomUUID(),
      ownerPrincipalId: owner,
      executionNodeId: machine,
      accountContextId: `native-${machine}:${owner}`,
      cwd: fixture,
      executable: '/usr/bin/true',
      version: 'fixture 1',
      mode: 'default',
      accountMode: 'native',
      state: 'closed',
      name: `Session ${index}`,
      stderrTail: `${index} ${'fixture text '.repeat(75)}`,
      capabilities: {
        ...{ modes: ['default'], streaming: true, tools: true, approvals: true },
        ...{ questions: true, interrupt: true, resume: true },
      },
      processStopped: true,
      processStopReason: 'process-exit',
    };
    await writeFile(
      path.join(directory, `${id}.journal`),
      `${JSON.stringify({ info, context: {} })}\n`,
      { mode: 0o600 },
    );
  }
  return ids;
}

const result: { steps: Record<string, unknown>[]; [detail: string]: unknown } = {
  rows: ROWS,
  mbits: MBITS,
  sendsDeltas,
  steps: [],
};
let failure: unknown;
try {
  const stack = await startIsolatedStack(
    { root: gatewayRoot, evidence, env, fixture: farm, reaper },
    parts,
  );
  const { port } = stack;
  const call = <T,>(method: string, params: unknown = {}) =>
    parts.connection!.call<T>(method, params);
  const issue = async (subject: object, roles: unknown[] = []) => {
    const { principal } = await call<{ principal: { id: string } }>('principal.create', {
      subject,
      roles,
    });
    const { secret } = await call<{ secret: string }>('credential.issue', {
      principalId: principal.id,
      displayName: 'proof',
    });
    return { id: principal.id, secret };
  };
  const everything = { role: 'admin', scope: { kind: 'global' } };
  /** A person connects with a session, so that an administrator is not refused. */
  const signIn = async (name: string, roles: unknown[]) => {
    const { id, secret } = await issue({ type: 'person', displayName: name }, roles);
    const client = new GatewayClient({ url: `ws://127.0.0.1:${port}`, timeout: 30_000 });
    const grant = parsePersonSessionGrant(
      await client.call('auth.session.exchange', {
        ...{ credential: secret, deviceName: 'Proof', deviceKind: 'cli' },
      }),
    );
    return { id, secret: grant!.accessToken };
  };
  const lead = await signIn('Lead', [everything]);
  const guest = await signIn('Guest', []);
  const token = lead.secret;
  parts.connection!.close();
  parts.connection = await new GatewayClient({
    ...{ url: `ws://127.0.0.1:${port}`, timeout: 30_000, credential: { token } },
  }).connect();
  const machines: Record<string, { secret: string; owner: string; ids: string[] }> = {};
  for (const [machine, owner, count] of [
    ['farm-node', lead.id, ROWS - 20],
    ['guest-node', guest.id, 20],
  ] as const) {
    const { secret } = await issue({
      ...{ type: 'node', machine, displayName: machine, nativeOwnerPrincipalId: owner },
    });
    machines[machine] = { secret, owner, ids: await seed(machine, owner, count) };
  }
  const startNode = (machine: string) => {
    const { secret, owner } = machines[machine];
    const node = startWorkspaceProcess(
      {
        root,
        evidence,
        env: {
          ...env,
          FARMSLOT_ROOT: path.join(fixture, machine),
          FARMSLOT_HOME: path.join(fixture, machine, 'home'),
          FARMSLOT_NODE_TOKEN: secret,
          FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: owner,
          GATEWAY_URL: `ws://127.0.0.1:${port}`,
          MACHINE_NAME: machine,
          SCREEN_CONTROL_SOCKET: path.join(fixture, `${machine}.sock`),
        },
      },
      '@farmslot/node',
      `${machine}.log`,
    );
    reaper.group(node.pid);
    nodes.set(machine, node);
  };
  const listed = async (count: number) => {
    let seen = '';
    await poll(
      `${count} listed sessions`,
      async () => {
        const list = await call<NativeSessionListResult>(LIST);
        const now = `${list.sessions.length} ${JSON.stringify(list.unavailableExecutionNodes)}`;
        if (now !== seen) console.log(`listed: ${(seen = now)}`);
        return list.sessions.length === count || undefined;
      },
      180_000,
    );
  };
  startNode('farm-node');
  startNode('guest-node');
  await listed(ROWS);

  const apps = {
    admin: await openApp(port, token),
    guest: await openApp(port, guest.secret),
  };
  /** An observed read words an offline node's message differently, so only the node counts. */
  const shown = (list?: NativeSessionListResult) => ({
    sessions: list?.sessions,
    offline: list?.unavailableExecutionNodes?.map((node) => node.executionNodeId),
  });
  /** Waits until each cache holds exactly the list a plain read gives that person. */
  /**
   * `full` expects the whole list first and only deltas after it, `delta` at least one delta, and
   * `quiet` no change this step has to show. No other whole list may arrive.
   */
  const settle = async (
    step: string,
    expected: Record<keyof typeof apps, 'full' | 'delta' | 'quiet'>,
  ) => {
    const row: Record<string, unknown> = { step };
    for (const [name, app] of Object.entries(apps)) {
      const connection = await new GatewayClient({
        url: `ws://127.0.0.1:${port}`,
        timeout: 30_000,
        credential: { token: name === 'admin' ? token : guest.secret },
      }).connect();
      try {
        await poll(
          `${name} to hold the whole list after: ${step}`,
          async () => {
            const whole = await connection.call<NativeSessionListResult>(LIST, {});
            assert(!('revision' in whole), 'A reader without `since` gets the plain list');
            const held = app.held();
            try {
              assert.deepEqual(shown(held), shown(whole));
            } catch {
              // Not there yet: the change may still be on its way.
              return undefined;
            }
            return app.ready() || undefined;
          },
          90_000,
        );
      } finally {
        connection.close();
      }
      const replies = app.lists.splice(0);
      row[name] = {
        rows: app.held()!.sessions.length,
        replies: replies.map((reply) => (reply.delta ? 'delta' : 'full')),
        bytes: replies.map((reply) => Buffer.byteLength(JSON.stringify(reply))),
      };
      const wanted = expected[name as keyof typeof apps];
      assert(wanted === 'quiet' || replies.length, `${name} read nothing: ${step}`);
      for (const [index, reply] of replies.entries()) {
        const whole = !sendsDeltas || (wanted === 'full' && index === 0);
        assert.equal(reply.delta ? 'delta' : 'full', whole ? 'full' : 'delta', `${name}: ${step}`);
      }
    }
    result.steps.push(row);
    console.log(JSON.stringify(row));
  };
  const change = async (machine: string, index: number) =>
    call('native.session.rename', {
      executionNodeId: machine,
      sessionId: machines[machine].ids[index],
      name: `Renamed ${randomUUID()}`,
    });

  /** Runs `act`, and drops the app's link once the reply it causes has started to arrive. */
  const cutReply = async (app: typeof apps.admin, at: string, act: () => Promise<unknown>) => {
    app.link.cutAt = at;
    await act();
    await poll('the link to drop', async () => (app.connected() ? undefined : true), 30_000);
    assert.equal(app.link.cutAt, '', 'The link dropped inside the reply');
    await app.connect();
  };

  await settle('first read', { admin: 'full', guest: 'full' });
  assert.equal(apps.admin.held()!.sessions.length, ROWS);
  assert.equal(apps.guest.held()!.sessions.length, 20);
  for (const index of [0, 5, 17]) await change('farm-node', index);
  await change('guest-node', 3);
  await settle('four sessions renamed', { admin: 'delta', guest: 'delta' });

  await change('farm-node', 9);
  await apps.admin.reopen();
  await apps.guest.reopen();
  await settle('link dropped between two reads', { admin: 'delta', guest: 'delta' });

  // The reply that carries the change never fully arrives; the reader still holds what it held.
  if (sendsDeltas) {
    await cutReply(apps.admin, '"delta":{', () => change('farm-node', 12));
    await settle('link dropped in the middle of a delta', { admin: 'delta', guest: 'quiet' });
  }

  const role = { principalId: guest.id, ...everything };
  await call('principal.grant', role);
  await apps.guest.reopen();
  await settle('guest may see every session', { admin: 'quiet', guest: 'full' });
  assert.equal(apps.guest.held()!.sessions.length, ROWS);
  const seenAsAdmin = apps.guest.held()!.revision;
  await call('principal.revokeRole', role);
  await change('farm-node', 14);
  await apps.guest.reopen();
  await settle('guest may see only its own again', { admin: 'delta', guest: 'full' });
  assert.equal(apps.guest.held()!.sessions.length, 20);
  if (sendsDeltas) {
    const own = await apps.guest.ask({ since: seenAsAdmin });
    const text = JSON.stringify(own);
    assert(own.delta, 'The guest still owns its earlier list, so it may be a base');
    assert(
      !machines['farm-node'].ids.some((id) => text.includes(id)),
      'A reply from a wider base names no session the reader may not see now',
    );
  }

  await stopProcess(nodes.get('guest-node'));
  await listed(ROWS - 20);
  await settle('node offline', { admin: 'delta', guest: 'delta' });
  startNode('guest-node');
  await listed(ROWS);
  await settle('node back', { admin: 'delta', guest: 'delta' });

  const revision = apps.admin.held()!.revision;
  const other = await new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    timeout: 30_000,
    credential: { token: guest.secret },
  }).connect();
  const foreign = await other.call<NativeSessionListReply>(LIST, { since: revision ?? 'x' });
  assert(!foreign.delta && foreign.sessions?.length === 20, "Another reader's revision");
  // Omitted, null and empty parameters ask for the plain list, as they always did.
  for (const params of [undefined, null, {}]) {
    const plain = await apps.guest.ask(params);
    assert(plain.sessions?.length === 20 && !plain.revision, `Plain list for ${String(params)}`);
  }
  other.close();

  // Same socket, after one change: what it cost before, and what it costs now.
  const { revision: since = null } = apps.admin.held()!;
  await change('farm-node', 21);
  result.link = { before: await apps.admin.time({}), after: await apps.admin.time({ since }) };
  console.log(JSON.stringify(result.link));

  await settle('one session renamed', { admin: 'delta', guest: 'quiet' });

  await stopProcess(parts.gateway);
  parts.connection!.close();
  parts.gateway = startWorkspaceProcess(
    {
      root: gatewayRoot,
      evidence,
      env: {
        ...env,
        FARMSLOT_ROOT: farm,
        FARMSLOT_HOME: path.join(farm, 'home'),
        FARMSLOT_PROJECTS_DIR: path.join(farm, 'projects'),
        FARMSLOT_POOL_DIR: path.join(farm, 'pool'),
        FARMSLOT_RUNS_DIR: path.join(farm, 'runs'),
        FARMSLOT_DISPATCH_QUEUE_FILE: path.join(farm, 'queue.json'),
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
        FARMSLOT_GATEWAY_PROFILE: 'proof',
        FARMSLOT_DISABLE_ORCHESTRATION: '1',
        FARMSLOT_DISPATCH_PRESSURE_ADMISSION: 'off',
      },
    },
    '@farmslot/gateway',
    'gateway-restarted.log',
  );
  reaper.group(parts.gateway.pid);
  parts.connection = await connectGateway({
    ...{ url: `ws://127.0.0.1:${port}`, token, gateway: parts.gateway },
    ...{ log: 'gateway-restarted.log', budgetMs: 60_000 },
  });
  await listed(ROWS);
  apps.admin.link.cutAt = '"sessions":[';
  await apps.admin.connect();
  await poll('the link to drop', async () => (apps.admin.connected() ? undefined : true), 30_000);
  await apps.admin.connect();
  await apps.guest.connect();
  assert.equal(apps.admin.link.cutAt, '', 'The first reply after the restart was the whole list');
  await settle('gateway restarted, link dropped in the middle of the full list', {
    admin: 'delta',
    guest: 'full',
  });
} catch (error) {
  failure = error;
}
await cleanup();
result.pass = failure === undefined;
if (failure) result.failure = String(failure);
await writeJson(path.join(evidence, 'result.json'), result);
if (failure) throw failure;
console.log(JSON.stringify({ pass: true, link: result.link }));
