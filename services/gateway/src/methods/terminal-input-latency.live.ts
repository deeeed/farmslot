import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import WebSocket, { type WebSocketServer } from 'ws';

import { Events, Methods, type Run, type TmuxWorkerRef } from '@farmslot/protocol';

const WORKTREE = process.cwd();
const ECHO_SCRIPT =
  'process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdout.write("READY\\n"); process.stdin.on("data", (b) => process.stdout.write(b));';

interface DataEventPayload {
  slotId?: string;
  worker?: { target: string };
  data: string;
}

function summarize(label: string, values: number[]) {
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

function runTmux(sock: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const res = spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], {
    env,
    encoding: 'utf8',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`tmux ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

function createEchoWaiter(
  listeners: Array<(payload: DataEventPayload) => void>,
  matcher: (payload: DataEventPayload) => boolean,
) {
  let acc = '';
  const waiters: Array<{ needle: string; resolve: () => void }> = [];
  const listener = (payload: DataEventPayload) => {
    if (!matcher(payload)) return;
    acc += payload.data;
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (acc.includes(waiters[i]!.needle)) waiters.splice(i, 1)[0]!.resolve();
    }
  };
  listeners.push(listener);
  return {
    waitFor(needle: string, timeoutMs = 5000): Promise<void> {
      if (acc.includes(needle)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for echo ${JSON.stringify(needle)}`)),
          timeoutMs,
        );
        waiters.push({ needle, resolve: () => (clearTimeout(timer), resolve()) });
      });
    },
    reset: () => (acc = ''),
    dispose: () => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };
}

async function connectUiClient(gwUrl: string, token: string) {
  const ws = new WebSocket(gwUrl, { perMessageDeflate: false });
  ws.on('upgrade', (res) => res.socket?.setNoDelay?.(true));
  await once(ws, 'open');
  let reqId = 0;
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const dataListeners: Array<(payload: DataEventPayload) => void> = [];
  ws.on('message', (raw: Buffer) => {
    const frame = JSON.parse(raw.toString('utf8')) as {
      type?: string;
      id?: string;
      ok?: boolean;
      payload?: unknown;
      event?: string;
      error?: { code?: string; message?: string };
    };
    if (frame.type === 'res' && frame.id) {
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      if (frame.ok) entry.resolve(frame.payload);
      else entry.reject(new Error(`${frame.error?.code ?? 'ERR'}: ${frame.error?.message ?? ''}`));
    } else if (frame.type === 'event' && frame.event === Events.TERMINAL_DATA) {
      for (const fn of dataListeners) fn(frame.payload as DataEventPayload);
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
  return { rpc, dataListeners, close: () => ws.terminate() };
}

function instrumentNodeRpcs(nodeWs: WebSocket) {
  let counts: Record<string, number> = {};
  const origSend = nodeWs.send.bind(nodeWs);
  nodeWs.send = ((data: Parameters<WebSocket['send']>[0], ...rest: unknown[]) => {
    if (typeof data === 'string' && data.startsWith('{')) {
      const parsed = JSON.parse(data) as { type?: string; method?: string };
      if (parsed.type === 'req' && typeof parsed.method === 'string') {
        counts[parsed.method] = (counts[parsed.method] ?? 0) + 1;
      }
    }
    return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
  }) as WebSocket['send'];
  return { reset: () => (counts = {}), snapshot: () => ({ ...counts }) };
}

async function measureSingleAndBurst(
  label: string,
  echo: ReturnType<typeof createEchoWaiter>,
  counter: ReturnType<typeof instrumentNodeRpcs>,
  sendChar: (ch: string) => Promise<unknown>,
) {
  await sendChar('W');
  await echo.waitFor('W');
  echo.reset();
  counter.reset();
  const singleRpc: number[] = [];
  const singleEcho: number[] = [];
  for (const ch of 'abcdefghij') {
    echo.reset();
    const t0 = performance.now();
    const echoPromise = echo.waitFor(ch);
    await sendChar(ch);
    singleRpc.push(performance.now() - t0);
    await echoPromise;
    singleEcho.push(performance.now() - t0);
  }
  const singleNodeRpcs = counter.snapshot();
  counter.reset();
  const burstChars = 'abcdefghijklmnopqrstuvwxy';
  const burstRpc: number[] = [];
  const inFlight: Promise<void>[] = [];
  for (let i = 0; i < burstChars.length; i++) {
    const t0 = performance.now();
    inFlight.push(sendChar(burstChars[i]!).then(() => void (burstRpc[i] = performance.now() - t0)));
    if (i + 1 < burstChars.length) await new Promise((r) => setTimeout(r, 80));
  }
  await Promise.all(inFlight);
  return {
    single: {
      rpc: summarize(`${label}.single.rpc`, singleRpc),
      echo: summarize(`${label}.single.echo`, singleEcho),
      nodeRpcs: singleNodeRpcs,
    },
    burst25x80ms: { rpc: summarize(`${label}.burst.rpc`, burstRpc), nodeRpcs: counter.snapshot() },
  };
}

async function setupFixture(root: string, machine: string, slotId: string, runId: string) {
  const dirs = ['pool', 'projects', 'runs', 'home', 'native', 'repo'];
  await Promise.all(dirs.map((d) => mkdir(path.join(root, d), { recursive: true })));
  const statusPath = path.join(root, 'farm-status.json');
  await Promise.all([
    writeFile(
      path.join(root, 'pool', `${machine}.json`),
      JSON.stringify({
        machine,
        host: '127.0.0.1',
        ssh_user: 'bench',
        project: 'bench',
        platform: 'cli',
        os: process.platform === 'darwin' ? 'macos' : 'linux',
        env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
        tmux_workers: { include: [{ session: 'bench-*' }] },
        slots: [
          {
            id: slotId,
            enabled: true,
            mode: 'dispatch',
            project: 'bench',
            repo: path.join(root, 'repo'),
            session: slotId,
          },
        ],
      }),
    ),
    writeFile(
      statusPath,
      JSON.stringify({
        slots: [{ slot: slotId, slot_epoch: 1, current_run_id: runId, status: 'running' }],
      }),
    ),
  ]);
  return statusPath;
}

async function startBenchRuntime(
  root: string,
  tmuxDir: string,
  tmuxEnv: NodeJS.ProcessEnv,
  machine: string,
  slotId: string,
  runId: string,
  slotPaneId: string,
  statusPath: string,
) {
  const farmEnv = {
    FARMSLOT_ROOT: WORKTREE,
    FARMSLOT_HOME: path.join(root, 'home'),
    FARMSLOT_POOL_DIR: path.join(root, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
    FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
    FARMSLOT_NATIVE_STATE_DIR: path.join(root, 'native'),
  };
  Object.assign(process.env, {
    ...farmEnv,
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_TEST_STATUS_FILE: statusPath,
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    TMUX_TMPDIR: tmuxDir,
  });
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;

  const { createGatewayAuthRuntime } = await import('../security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } = await import('../server.js');
  const { getNode } = await import('../fleet/machine-registry.js');
  const { runs, syncRunIndexes } = await import('../runs/store/state.js');

  const now = new Date().toISOString();
  const benchRun: Run = {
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
        target: { session: slotId, target: slotPaneId },
        updatedAt: now,
      },
    ],
  };
  runs.set(runId, benchRun);
  syncRunIndexes(benchRun);

  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: farmEnv.FARMSLOT_HOME });
  const admin = auth.writer.createPrincipal({ type: 'service', displayName: 'Bench Admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const uiCred = auth.writer.issueCredential(admin.id, 'Bench UI');
  const nodeCred = auth.writer.issueCredential(
    auth.writer.createPrincipal({ type: 'node', machine, displayName: machine }, []).id,
    'Bench Node',
  );

  const server = createServer();
  const wss = createWebSocketServer(server, auth);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind isolated gateway');
  const gwUrl = `ws://127.0.0.1:${addr.port}/ws`;

  let nodeOutput = '';
  const nodeChild = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(WORKTREE, 'services/node/src/index.ts')],
    {
      cwd: WORKTREE,
      env: {
        ...tmuxEnv,
        ...farmEnv,
        TSX_TSCONFIG_PATH: path.join(WORKTREE, 'services/node/tsconfig.json'),
        GATEWAY_URL: gwUrl,
        MACHINE_NAME: machine,
        FARMSLOT_NODE_TOKEN: nodeCred.secret,
        FARMSLOT_SCREEN_CONTROL_SOCKET: path.join(root, 'screen-control.sock'),
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  nodeChild.stdout?.on('data', (c: Buffer) => (nodeOutput += c.toString('utf8')));
  nodeChild.stderr?.on('data', (c: Buffer) => (nodeOutput += c.toString('utf8')));

  const deadline = Date.now() + 15_000;
  let connectedNode: ReturnType<typeof getNode>;
  while (Date.now() < deadline) {
    const candidate = getNode(machine);
    if (candidate?.nodeLink?.commands === 1 && candidate.nodeLink?.terminalWrite === 1) {
      connectedNode = candidate;
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!connectedNode) throw new Error(`Node failed to connect with nodeLink:\n${nodeOutput}`);
  return {
    gwUrl,
    uiToken: uiCred.secret,
    connectedNode,
    server,
    wss,
    nodeChild,
    disposeObs: disposeServerResourceObservations,
  };
}

async function stopBenchRuntime(
  ui: { close(): void } | undefined,
  runtime:
    | {
        server: Server;
        wss: WebSocketServer;
        nodeChild: ReturnType<typeof spawn>;
        disposeObs: () => void;
      }
    | undefined,
  tmuxSock: string,
  tmuxEnv: NodeJS.ProcessEnv,
  tmuxDir: string,
  root: string,
) {
  ui?.close();
  if (runtime?.nodeChild && !runtime.nodeChild.killed) runtime.nodeChild.kill('SIGKILL');
  if (runtime?.wss) {
    for (const socket of runtime.wss.clients) socket.terminate();
    await new Promise<void>((r) => runtime.wss.close(() => r()));
  }
  if (runtime?.server.listening) await new Promise<void>((r) => runtime.server.close(() => r()));
  runtime?.disposeObs();
  spawnSync('tmux', ['-S', tmuxSock, 'kill-server'], { env: tmuxEnv, stdio: 'ignore' });
  await Promise.all([
    rm(tmuxDir, { recursive: true, force: true }),
    rm(root, { recursive: true, force: true }),
  ]);
}

async function main() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fs-term-bench-'));
  const tmuxDir = await mkdtemp(path.join(os.tmpdir(), 'fs-tmux-bench-'));
  const uid = process.getuid?.() ?? 0;
  await mkdir(path.join(tmuxDir, `tmux-${uid}`), { mode: 0o700, recursive: true });
  const tmuxSock = path.join(tmuxDir, `tmux-${uid}`, 'default');
  const tmuxEnv: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxDir };
  delete tmuxEnv.TMUX;
  delete tmuxEnv.TMUX_PANE;
  delete tmuxEnv.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  const machine = 'bench-node';
  const slotId = 'bench-slot-1';
  const workerSession = 'bench-worker-1';
  const runId = 'bench-run-1';
  let runtime: Awaited<ReturnType<typeof startBenchRuntime>> | undefined;
  let ui: Awaited<ReturnType<typeof connectUiClient>> | undefined;
  try {
    const statusPath = await setupFixture(root, machine, slotId, runId);
    const makePane = (s: string) =>
      runTmux(tmuxSock, tmuxEnv, [
        'new-session',
        '-d',
        '-P',
        '-F',
        '#{pane_id}',
        '-s',
        s,
        `${process.execPath} -e '${ECHO_SCRIPT}'`,
      ]);
    const slotPaneId = makePane(slotId);
    const workerPaneId = makePane(workerSession);
    await new Promise((r) => setTimeout(r, 250));
    runtime = await startBenchRuntime(
      root,
      tmuxDir,
      tmuxEnv,
      machine,
      slotId,
      runId,
      slotPaneId,
      statusPath,
    );
    const counter = instrumentNodeRpcs(runtime.connectedNode.ws);
    ui = await connectUiClient(runtime.gwUrl, runtime.uiToken);

    const slotEcho = createEchoWaiter(ui.dataListeners, (p) => p.slotId === slotId);
    await ui.rpc(Methods.TERMINAL_SUBSCRIBE, {
      slotId,
      runId,
      interactive: true,
      cols: 120,
      rows: 40,
    });
    await ui.rpc(Methods.TERMINAL_RESIZE, { slotId, runId, cols: 120, rows: 40 });
    const slotMetrics = await measureSingleAndBurst('slot', slotEcho, counter, (ch) =>
      ui!.rpc(Methods.TERMINAL_INPUT, { slotId, runId, data: ch }),
    );
    runTmux(tmuxSock, tmuxEnv, ['copy-mode', '-t', slotPaneId]);
    const inModeBefore = runTmux(tmuxSock, tmuxEnv, [
      'display-message',
      '-p',
      '-t',
      slotPaneId,
      '#{pane_in_mode}',
    ]);
    slotEcho.reset();
    await ui.rpc(Methods.TERMINAL_INPUT, { slotId, runId, data: 'Z' });
    await slotEcho.waitFor('Z');
    const inModeAfter = runTmux(tmuxSock, tmuxEnv, [
      'display-message',
      '-p',
      '-t',
      slotPaneId,
      '#{pane_in_mode}',
    ]);
    slotEcho.dispose();

    const workerRef: TmuxWorkerRef = {
      nodeId: machine,
      session: workerSession,
      window: '0',
      pane: '0',
      target: workerPaneId,
      paneId: workerPaneId,
    };
    const workerEcho = createEchoWaiter(ui.dataListeners, (p) => p.worker?.target === workerPaneId);
    await ui.rpc(Methods.TERMINAL_WORKER_SUBSCRIBE, { worker: workerRef, cols: 120, rows: 40 });
    await ui.rpc(Methods.TERMINAL_WORKER_RESIZE, { worker: workerRef, cols: 120, rows: 40 });
    const workerMetrics = await measureSingleAndBurst('worker', workerEcho, counter, (ch) =>
      ui!.rpc(Methods.TERMINAL_WORKER_INPUT, { worker: workerRef, data: ch }),
    );
    workerEcho.dispose();
    console.log(
      JSON.stringify(
        {
          slotTarget: slotPaneId,
          workerTarget: workerPaneId,
          slot: slotMetrics,
          slotCopyModeExit: { inModeBefore, inModeAfter },
          worker: workerMetrics,
        },
        null,
        2,
      ),
    );
  } finally {
    await stopBenchRuntime(ui, runtime, tmuxSock, tmuxEnv, tmuxDir, root);
  }
}

await main();
process.exit(0);
