import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { open, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import WebSocket, { type WebSocketServer } from 'ws';

import { Events, Methods, type Run } from '@farmslot/protocol';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

export const FRAMED_ECHO_SCRIPT =
  'let n=0;process.stdin.setRawMode?.(true);process.stdin.resume();process.stdout.write("READY\\n");process.stdin.on("data",(b)=>{for(const ch of b.toString("utf8"))process.stdout.write("<<R:"+(++n)+":"+ch+">>");});';

export interface DataPayload {
  slotId?: string;
  worker?: { target: string };
  data: string;
}

export interface BenchCleanupState {
  ui?: { close(): void };
  server?: Server;
  wss?: WebSocketServer;
  nodeChild?: ReturnType<typeof spawn>;
  disposeObs?: () => void;
  delayProxy?: TcpServer;
  tmuxSock: string;
  tmuxEnv: NodeJS.ProcessEnv;
  tmuxDir: string;
  root: string;
  cleaned: boolean;
}

export function summarize(label: string, values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const p = (pct: number) =>
    sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((pct / 100) * sorted.length) - 1))] ??
    0;
  const r = (n: number) => Number(n.toFixed(2));
  const avg = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  return {
    label,
    count: values.length,
    firstMs: r(values[0] ?? 0),
    lastMs: r(values.at(-1) ?? 0),
    minMs: r(sorted[0] ?? 0),
    p50Ms: r(p(50)),
    p95Ms: r(p(95)),
    maxMs: r(sorted.at(-1) ?? 0),
    avgMs: r(avg),
  };
}

export function runTmux(sock: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const res = spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], {
    env,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`tmux ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

export function createFramedEchoWaiter(
  listeners: Array<(payload: DataPayload) => void>,
  matcher: (payload: DataPayload) => boolean,
) {
  let acc = '';
  const seenAt = new Map<string, number>();
  const waiters: Array<{ token: string; resolve: (arrivedAt: number) => void }> = [];
  const listener = (payload: DataPayload) => {
    if (!matcher(payload)) return;
    const arrivedAt = performance.now();
    acc += payload.data;
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (acc.includes(waiters[i]!.token)) {
        seenAt.set(waiters[i]!.token, arrivedAt);
        waiters.splice(i, 1)[0]!.resolve(arrivedAt);
      }
    }
  };
  listeners.push(listener);
  return {
    waitFor(token: string, timeoutMs = 5000): Promise<number> {
      const prior = seenAt.get(token);
      if (prior !== undefined) return Promise.resolve(prior);
      if (acc.includes(token)) return Promise.resolve(performance.now());
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for framed echo ${JSON.stringify(token)}`)),
          timeoutMs,
        );
        waiters.push({ token, resolve: (at) => (clearTimeout(timer), resolve(at)) });
      });
    },
    reset: () => ((acc = ''), seenAt.clear()),
    dispose: () => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };
}

export async function connectUiClient(gwUrl: string, token: string) {
  const ws = new WebSocket(gwUrl);
  await once(ws, 'open');
  let reqId = 0;
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const dataListeners: Array<(payload: DataPayload) => void> = [];
  ws.on('message', (raw: Buffer) => {
    const f = JSON.parse(raw.toString('utf8')) as {
      type?: string;
      id?: string;
      ok?: boolean;
      payload?: unknown;
      event?: string;
      error?: { code?: string; message?: string };
    };
    if (f.type === 'res' && f.id) {
      const e = pending.get(f.id);
      if (!e) return;
      pending.delete(f.id);
      if (f.ok) e.resolve(f.payload);
      else e.reject(new Error(`${f.error?.code ?? 'ERR'}: ${f.error?.message ?? ''}`));
    } else if (f.type === 'event' && f.event === Events.TERMINAL_DATA) {
      for (const fn of dataListeners) fn(f.payload as DataPayload);
    }
  });
  const rpc = (method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = `r${++reqId}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  await rpc(Methods.AUTH_CONNECT, { token, clientKind: 'ui' });
  return { rpc, dataListeners, socket: ws, close: () => ws.terminate() };
}

export function instrumentNodeRpcs(nodeWs: WebSocket) {
  let counts: Record<string, number> = {};
  const origSend = nodeWs.send.bind(nodeWs);
  nodeWs.send = ((data: Parameters<WebSocket['send']>[0], ...rest: unknown[]) => {
    if (typeof data === 'string' && data.startsWith('{')) {
      const p = JSON.parse(data) as { type?: string; method?: string };
      if (p.type === 'req' && typeof p.method === 'string') {
        counts[p.method] = (counts[p.method] ?? 0) + 1;
      }
    }
    return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
  }) as WebSocket['send'];
  return { reset: () => (counts = {}), snapshot: () => ({ ...counts }) };
}

/** Counts the gateway process's own `FileHandle.sync()` calls; the node is another process. */
export function countFileSyncs() {
  let count = 0;
  const patched = open('/dev/null', 'r').then(async (handle) => {
    const prototype = Object.getPrototypeOf(handle) as { sync(): Promise<void> };
    const original = prototype.sync;
    prototype.sync = function (this: unknown) {
      count += 1;
      return Reflect.apply(original, this, []);
    };
    await handle.close();
  });
  return { ready: patched, reset: () => void (count = 0), count: () => count };
}

/** Forwards to the gateway with a fixed one-way delay each way, as a slower network would. */
async function startDelayProxy(port: number, delayMs: number): Promise<TcpServer> {
  const proxy = createTcpServer((client) => {
    const upstream = connect(port, '127.0.0.1');
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      from.setNoDelay(true);
      from.on('data', (chunk) => setTimeout(() => to.writable && to.write(chunk), delayMs));
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  return proxy;
}

export async function writePoolFile(
  root: string,
  machine: string,
  slots: Array<{ id: string; session: string }>,
  tmuxWorkers: Record<string, unknown>,
) {
  const poolFile = path.join(root, 'pool', `${machine}.json`);
  await writeFile(
    poolFile,
    JSON.stringify({
      machine,
      host: '127.0.0.1',
      ssh_user: 'bench',
      project: 'bench',
      platform: 'cli',
      os: process.platform === 'darwin' ? 'macos' : 'linux',
      env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
      tmux_workers: tmuxWorkers,
      slots: slots.map((s) => ({
        id: s.id,
        enabled: true,
        mode: 'dispatch',
        project: 'bench',
        repo: path.join(root, 'repo'),
        session: s.session,
      })),
    }),
  );
  return poolFile;
}

export function makeBenchRun(runId: string, slotId: string, session: string, target: string): Run {
  const now = new Date().toISOString();
  return {
    id: runId,
    familyId: runId,
    lane: 'validation',
    flowType: 'dev',
    status: 'monitoring',
    project: 'bench',
    ticketOrPr: 'BENCH-1',
    slotId,
    branch: 'bench',
    taskFile: null,
    transport: 'tmux',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, model: null, runner: 'scripted' },
    createdAt: now,
    updatedAt: now,
    agentContexts: [
      {
        id: 'primary',
        role: 'primary',
        label: 'Primary',
        status: 'working',
        slotId,
        runId,
        runner: 'scripted',
        target: { session, target },
        updatedAt: now,
      },
    ],
  };
}

export async function startBenchRuntime(
  state: BenchCleanupState,
  machine: string,
  benchRuns: Run[],
  statusPath: string,
  options: { nodeDelayMs?: number; http?: RequestListener } = {},
) {
  const farmEnv = {
    FARMSLOT_ROOT: WORKTREE,
    FARMSLOT_HOME: path.join(state.root, 'home'),
    FARMSLOT_POOL_DIR: path.join(state.root, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(state.root, 'projects'),
    FARMSLOT_RUNS_DIR: path.join(state.root, 'runs'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(state.root, 'native'),
  };
  Object.assign(process.env, {
    ...farmEnv,
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_TEST_STATUS_FILE: statusPath,
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    TMUX_TMPDIR: state.tmuxDir,
  });
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;

  const { createGatewayAuthRuntime } = await import('../security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } = await import('../server.js');
  const { getNode } = await import('../fleet/machine-registry.js');
  const { runs, syncRunIndexes } = await import('../runs/store/state.js');
  for (const run of benchRuns) {
    runs.set(run.id, run);
    syncRunIndexes(run);
  }

  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: farmEnv.FARMSLOT_HOME });
  const admin = auth.writer.createPrincipal({ type: 'service', displayName: 'Bench Admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const uiCred = auth.writer.issueCredential(admin.id, 'Bench UI');
  const nodeCred = auth.writer.issueCredential(
    auth.writer.createPrincipal({ type: 'node', machine, displayName: machine }, []).id,
    'Bench Node',
  );

  const server = createServer(options.http);
  state.server = server;
  state.wss = createWebSocketServer(server, auth);
  state.disposeObs = disposeServerResourceObservations;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind isolated gateway');
  const gwUrl = `ws://127.0.0.1:${addr.port}/ws`;

  let nodeUrl = gwUrl;
  if (options.nodeDelayMs) {
    state.delayProxy = await startDelayProxy(addr.port, options.nodeDelayMs);
    const proxied = state.delayProxy.address();
    if (!proxied || typeof proxied === 'string') throw new Error('Failed to bind delay proxy');
    nodeUrl = `ws://127.0.0.1:${proxied.port}/ws`;
  }

  let nodeOutput = '';
  let childExited: number | null = null;
  const nodeChild = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(WORKTREE, 'services/node/src/index.ts')],
    {
      cwd: WORKTREE,
      env: {
        ...state.tmuxEnv,
        ...farmEnv,
        TSX_TSCONFIG_PATH: path.join(WORKTREE, 'services/node/tsconfig.json'),
        GATEWAY_URL: nodeUrl,
        MACHINE_NAME: machine,
        FARMSLOT_NODE_TOKEN: nodeCred.secret,
        SCREEN_CONTROL_SOCKET: path.join(state.root, 'screen-control.sock'),
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  // Register child ownership immediately so startup timeout or signal terminates it cleanly.
  state.nodeChild = nodeChild;
  nodeChild.stdout?.on('data', (c: Buffer) => (nodeOutput += c.toString('utf8')));
  nodeChild.stderr?.on('data', (c: Buffer) => (nodeOutput += c.toString('utf8')));
  nodeChild.once('exit', (code) => (childExited = code ?? 1));

  const deadline = Date.now() + 90_000; // Loading the node from source is slow on a busy host.
  let connectedNode: ReturnType<typeof getNode>;
  while (Date.now() < deadline) {
    if (childExited !== null) throw new Error(`Node exited (${childExited}):\n${nodeOutput}`);
    const candidate = getNode(machine);
    if (candidate?.nodeLink?.commands === 1 && candidate.nodeLink?.terminalWrite === 1) {
      connectedNode = candidate;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!connectedNode) throw new Error(`Node failed to connect with nodeLink:\n${nodeOutput}`);
  return { gwUrl, uiToken: uiCred.secret, connectedNode };
}

export async function stopBenchRuntime(state: BenchCleanupState): Promise<void> {
  if (state.cleaned) return;
  state.cleaned = true;
  state.ui?.close();
  if (state.nodeChild && !state.nodeChild.killed) state.nodeChild.kill('SIGKILL');
  if (state.wss) {
    for (const socket of state.wss.clients) socket.terminate();
    await new Promise<void>((r) => state.wss!.close(() => r()));
  }
  if (state.server?.listening) await new Promise<void>((r) => state.server!.close(() => r()));
  state.disposeObs?.();
  state.delayProxy?.close();
  spawnSync('tmux', ['-S', state.tmuxSock, 'kill-server'], {
    env: state.tmuxEnv,
    stdio: 'ignore',
  });
  await Promise.all([
    rm(state.tmuxDir, { recursive: true, force: true }),
    rm(state.root, { recursive: true, force: true }),
  ]);
}
