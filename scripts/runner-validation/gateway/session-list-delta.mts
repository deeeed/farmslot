/**
 * Reads the session list through the real shared cache on a slow link, and checks after every change
 * that what the cache holds equals the whole list a plain read returns. Two people with different
 * machines read one gateway. Their links drop, a node leaves and returns, and the gateway restarts.
 * Isolated: its own gateway, two nodes and seeded ended sessions; no runner or model is started.
 *
 * node --import tsx scripts/runner-validation/gateway/session-list-delta.mts [evidence dir]
 * SESSION_LIST_ROWS sets the list size, SESSION_LIST_MBITS the link speed.
 * SESSION_LIST_GATEWAY_ROOT runs the gateway from another checkout, for one that ignores `since`.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { GatewayClient } from '../../../packages/cli/src/gateway-client.js';
import {
  createGatewayResourceCache,
  createResourceCacheTransport,
  nativeObservationQuery,
  requestResourceRead,
} from '../../../packages/protocol/src/client-cache/index.js';
import type {
  GatewayAuthConnectResult,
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

const ROWS = Number(process.env.SESSION_LIST_ROWS ?? 730);
const MBITS = Number(process.env.SESSION_LIST_MBITS ?? 2);
const LIST = 'native.session.list';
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
  YARN_INJECT_ENVIRONMENT_FILES: path.join(fixture, 'no-yarn-env?'),
};
await mkdir(env.HOME!, { recursive: true });

const reaper = startReaper();
reaper.path(fixture);
const parts: IsolatedStackParts = {};
const nodes = new Map<string, ReturnType<typeof startWorkspaceProcess>>();
const closers: Array<() => unknown> = [];
const cleanup = cleanupOnExit(async () => {
  for (const close of closers) await close();
  parts.connection?.close();
  for (const node of nodes.values()) await stopProcess(node);
  await stopProcess(parts.gateway);
  await rm(fixture, { recursive: true, force: true });
  reaper.done();
});

/** Ended sessions as a native host leaves them on disk, about 1.8 KB a listed row. */
async function seed(machine: string, owner: string, count: number): Promise<string[]> {
  const directory = path.join(fixture, machine, 'home/state/native-sessions/sessions');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const ids = Array.from({ length: count }, () => randomUUID());
  for (const [index, id] of ids.entries()) {
    const info = {
      id,
      generation: randomUUID(),
      hostPid: 1,
      runner: 'claude',
      nativeSessionId: randomUUID(),
      ownerPrincipalId: owner,
      executionNodeId: 'local',
      accountContextId: `native-local:${owner}`,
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

/** Relays to the gateway, passing on its replies at `MBITS` and counting them. */
async function slowLink(port: number) {
  const link = { url: '', received: 0, drop: () => {} };
  const open = new Set<net.Socket>();
  const server = net.createServer((viewer) => {
    const gateway = net.connect(port, '127.0.0.1');
    const queue: Buffer[] = [];
    let waiting = 0;
    let budget = 0;
    let last = performance.now();
    gateway.on('data', (chunk) => {
      queue.push(chunk);
      waiting += chunk.length;
      if (waiting > 256 * 1024) gateway.pause();
    });
    viewer.pipe(gateway);
    const timer = setInterval(() => {
      const now = performance.now();
      const rate = (MBITS * 1e6) / 8_000;
      budget = Math.min(budget + (now - last) * rate, rate * 50);
      last = now;
      while (queue.length && budget >= 1) {
        const chunk = queue.shift()!;
        const part = chunk.subarray(0, Math.floor(budget));
        viewer.write(part);
        if (part.length < chunk.length) queue.unshift(chunk.subarray(part.length));
        budget -= part.length;
        waiting -= part.length;
        link.received += part.length;
      }
      if (waiting < 128 * 1024) gateway.resume();
    }, 5);
    open.add(viewer);
    const end = () => {
      clearInterval(timer);
      open.delete(viewer);
      viewer.destroy();
      gateway.destroy();
    };
    for (const side of [viewer, gateway]) side.on('close', end).on('error', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  link.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  link.drop = () => open.forEach((socket) => socket.destroy());
  closers.push(() => {
    link.drop();
    server.close();
  });
  return link;
}

type Reply = { ok: boolean; payload: unknown; error?: { code: string }; resourceState?: never };

/** One person's app: the shared cache on a socket of its own. */
async function openApp(port: number, token: string) {
  const link = await slowLink(port);
  let socket: WebSocket | undefined;
  let authentication: GatewayAuthConnectResult | undefined;
  let connections = 0;
  let requests = 0;
  const waiting = new Map<string, (reply: Reply) => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const changed = new Set<() => void>();
  const lists: NativeSessionListReply[] = [];
  const send = async (method: string, params: unknown, observed = false) => {
    const id = String(++requests);
    const reply = await new Promise<Reply>((resolve) => {
      waiting.set(id, resolve);
      socket!.send(
        JSON.stringify({
          ...{ type: 'req', id, method, params },
          ...(observed ? { resourceRead: { version: 1 } } : {}),
        }),
      );
    });
    if (!reply.ok) throw Object.assign(new Error(JSON.stringify(reply.error)), reply.error);
    if (method === LIST && observed) lists.push(reply.payload as NativeSessionListReply);
    return reply;
  };
  const connect = async (to = link.url) => {
    const next = new WebSocket(to);
    await new Promise((resolve, reject) => {
      next.onopen = resolve;
      next.onerror = () => reject(new Error('The link did not open'));
    });
    socket = next;
    next.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'res') {
        waiting.get(frame.id)?.(frame);
        waiting.delete(frame.id);
      } else for (const listener of events.get(frame.event) ?? []) listener(frame.payload);
    };
    next.onclose = () => {
      authentication = undefined;
      for (const settle of waiting.values())
        settle({ ok: false, payload: undefined, error: { code: 'DISCONNECTED' } });
      waiting.clear();
      changed.forEach((listener) => listener());
    };
    const auth = await send('auth.connect', { clientKind: 'ui', clientName: 'proof', token });
    authentication = auth.payload as GatewayAuthConnectResult;
    connections++;
    changed.forEach((listener) => listener());
  };
  const transport = createResourceCacheTransport(
    {
      requestResource: <T,>(method: Parameters<typeof requestResourceRead>[0], params: unknown) =>
        requestResourceRead<T>(method, params, async <R,>(observed: boolean) => {
          const { payload, resourceState } = await send(method, params, observed);
          return (observed ? { data: payload, resourceState } : payload) as R;
        }),
      subscribe: (event, listener) => {
        events.set(event, (events.get(event) ?? new Set()).add(listener));
        return () => events.get(event)!.delete(listener);
      },
      onConnectionChange: (listener) => {
        changed.add(listener);
        return () => changed.delete(listener);
      },
      reconnect: () => {},
    },
    () => ({
      id: connections,
      connected: authentication !== undefined,
      gatewayUrl: `ws://127.0.0.1:${port}`,
      ...(authentication ? { authentication } : {}),
    }),
  );
  await connect();
  const cache = createGatewayResourceCache({ transport });
  const reader = authentication!.principal!.id;
  const query = nativeObservationQuery<NativeSessionListResult>(LIST, {}, reader);
  closers.push(
    cache.observe(query, () => {}),
    () => cache.dispose(),
    () => socket?.close(),
  );
  return {
    ...{ link, lists, reader, connect },
    held: () => cache.read(query).data,
    ready: () => cache.read(query).status === 'ready',
    /** How long the list, and a small read sent right behind it, take now. */
    time: async (params: unknown) => {
      const before = link.received;
      const start = performance.now();
      const list = send(LIST, params).then(() => performance.now() - start);
      await send('gateway.ping', {}).catch(() => undefined);
      const behindMs = Math.round(performance.now() - start);
      return { listMs: Math.round(await list), behindMs, bytes: link.received - before };
    },
  };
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
  const { port, token } = stack;
  const call = <T,>(method: string, params: unknown = {}) =>
    parts.connection!.call<T>(method, params);
  const { principals } = await call<{
    principals: Array<{ id: string; subject: { displayName: string } }>;
  }>('principal.list');
  const admin = principals.find((row) => row.subject.displayName === 'test-automation')!.id;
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
  const guest = await issue({ type: 'person', displayName: 'Guest' });
  const machines: Record<string, { secret: string; owner: string; ids: string[] }> = {};
  for (const [machine, owner, count] of [
    ['farm-node', admin, ROWS - 20],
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
  const listed = async (count: number) =>
    poll(
      `${count} listed sessions`,
      async () =>
        (await call<NativeSessionListResult>(LIST)).sessions.length === count || undefined,
      60_000,
    );
  startNode('farm-node');
  startNode('guest-node');
  await listed(ROWS);

  const apps = {
    admin: await openApp(port, token),
    guest: await openApp(port, guest.secret),
  };
  /** Waits until each cache holds exactly the list a plain read gives that person. */
  const settle = async (step: string, expected?: 'full' | 'delta') => {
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
            const { revision: _revision, ...held } = app.held() ?? { sessions: [] };
            try {
              assert.deepEqual(held, whole);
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
      const [first] = replies;
      if (first && expected && sendsDeltas)
        assert.equal(first.delta ? 'delta' : 'full', expected, `${name}: ${step}`);
      if (!sendsDeltas) assert(replies.every((reply) => !reply.delta));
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

  await settle('first read', 'full');
  assert.equal(apps.admin.held()!.sessions.length, ROWS);
  assert.equal(apps.guest.held()!.sessions.length, 20);
  for (const index of [0, 5, 17]) await change('farm-node', index);
  await change('guest-node', 3);
  await settle('four sessions renamed', 'delta');

  apps.admin.link.drop();
  apps.guest.link.drop();
  await change('farm-node', 9);
  await apps.admin.connect();
  await apps.guest.connect();
  await settle('link dropped between two reads', 'delta');

  await stopProcess(nodes.get('guest-node'));
  await listed(ROWS - 20);
  await settle('node offline', 'delta');
  startNode('guest-node');
  await listed(ROWS);
  await settle('node back', 'delta');

  const revision = apps.admin.held()!.revision;
  const other = await new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    timeout: 30_000,
    credential: { token: guest.secret },
  }).connect();
  const foreign = await other.call<NativeSessionListReply>(LIST, { since: revision ?? 'x' });
  assert(!foreign.delta && foreign.sessions?.length === 20, "Another reader's revision");
  other.close();

  // Same socket, same moment: what every change cost before, and what it costs now.
  result.link = {
    before: await apps.admin.time({}),
    after: await apps.admin.time({ since: apps.admin.held()!.revision ?? null }),
  };
  console.log(JSON.stringify(result.link));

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
  await apps.admin.connect();
  await apps.guest.connect();
  await settle('gateway restarted', 'full');
} catch (error) {
  failure = error;
}
await cleanup();
result.pass = failure === undefined;
if (failure) result.failure = String(failure);
await writeJson(path.join(evidence, 'result.json'), result);
if (failure) throw failure;
console.log(JSON.stringify({ pass: true, link: result.link }));
