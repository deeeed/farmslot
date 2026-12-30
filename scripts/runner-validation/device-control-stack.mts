// A private farm for ADR-081 live proofs: the real gateway, a real node process and one throwaway
// simulator and emulator. Two slots share the simulator, a third names it privately by its title,
// and a fourth owns the emulator.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer, type Server } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import WebSocket from 'ws';

import { type EventFrame, Methods, type Principal } from '@farmslot/protocol';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const run = promisify(execFile);

export const MACHINE = 'device-proof';
export const PROBE_APP = 'net.siteed.farmslot.inputprobe';
export const SLOT = {
  a: 'proof-a',
  b: 'proof-b',
  alias: 'proof-alias',
  android: 'proof-android',
} as const;
const METRO = { [SLOT.a]: 18_581, [SLOT.b]: 18_582 };

const policy = {
  requiresDedicated: true,
  outgoing: [
    { step: 'clear-app-data', bundleIds: [PROBE_APP] },
    { step: 'uninstall-app', bundleIds: [PROBE_APP] },
    { step: 'remove-port-mappings' },
  ],
  postconditions: [
    { check: 'apps-absent', bundleIds: [PROBE_APP] },
    { check: 'stores-empty' },
    { check: 'no-lease-port-mappings' },
    { check: 'device-healthy' },
  ],
  incoming: [
    { check: 'trusted-preflight' },
    { check: 'marker-absent' },
    { check: 'marker-written' },
    { check: 'endpoint-bound', expect: 'borrower-metro-port' },
  ],
};

function projectConfig(iosApp: string) {
  const sim = (command: string) => `xcrun simctl ${command}`;
  return {
    name: 'proof',
    default_branch: 'main',
    isolation_policies: { probe: policy },
    resources: {
      'ios-sim': {
        type: 'device',
        platform: 'ios',
        label: 'Shared simulator',
        streamable: true,
        controllable: true,
        hooks: {
          boot: `${sim(`install '{{udid}}' '${iosApp}'`)} && ${sim(`launch '{{udid}}' ${PROBE_APP}`)}`,
          health: 'true',
          shutdown: `${sim(`terminate '{{udid}}' ${PROBE_APP}`)} || true`,
        },
      },
      android: {
        type: 'device',
        platform: 'android',
        label: 'Emulator',
        streamable: true,
        controllable: true,
        hooks: { health: 'true' },
      },
      web: { type: 'browser', label: 'Browser', streamable: true, controllable: false },
    },
    runtime_capabilities: {
      providers: {
        'sim-app': {
          label: 'Probe app on the shared simulator',
          version: '1',
          share_policy: 'exclusive',
          cost: {
            class: 'low',
            resources: [{ id: 'ios-sim', kind: 'device', access: 'exclusive', scope: 'slot' }],
          },
          actions: {
            acquire: { kind: 'resource', resource_id: 'ios-sim', action: 'boot' },
            health: { kind: 'resource', resource_id: 'ios-sim', action: 'health' },
            release: { kind: 'resource', resource_id: 'ios-sim', action: 'shutdown' },
          },
          affected_resources: [
            { resource_id: 'ios-sim', ownership: 'capability', release_effect: 'stop' },
          ],
          release_effects: ['Stops the probe app.'],
          keep_warm_ms: 0,
        },
      },
    },
  };
}

function poolConfig(root: string, udid: string, simulator: string, serial: string) {
  const slot = (id: string, resources: object) => ({
    id,
    enabled: true,
    mode: 'dispatch',
    repo: path.join(root, 'repos', id),
    session: `device-proof-${id}`,
    resources,
  });
  return {
    machine: MACHINE,
    host: '127.0.0.1',
    ssh_user: userInfo().username,
    project: 'proof',
    platform: 'ios',
    os: 'macos',
    env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
    shared_resources: {
      'ios-sim-1': {
        identity: { udid },
        meta: { kind: 'simulator', platform: 'ios', dedicated: true },
        isolation: 'probe',
      },
    },
    slots: [
      ...[SLOT.a, SLOT.b].map((id) =>
        slot(id, {
          'ios-sim': { $shared: 'ios-sim-1' },
          'dev-server': { metro_port: METRO[id] },
        }),
      ),
      slot(SLOT.alias, { 'ios-sim': { simulator } }),
      { ...slot(SLOT.android, { android: { adb_serial: serial }, web: {} }), platform: 'android' },
    ],
  };
}

async function listen(server: Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

export interface StackClient {
  call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  events: EventFrame[];
  frames: Buffer[];
  close(): Promise<void>;
}

/** One real socket. Control belongs to it, so each test person opens their own. */
export async function connect(url: string, token: string): Promise<StackClient> {
  const ws = new WebSocket(url);
  const pending = new Map<string, (frame: Record<string, unknown>) => void>();
  const events: EventFrame[] = [];
  const frames: Buffer[] = [];
  ws.on('message', (data, binary) => {
    if (binary) {
      frames.push(Buffer.from(data as Buffer));
      return;
    }
    const frame = JSON.parse(String(data));
    if (frame.type === 'event') events.push(frame);
    else pending.get(frame.id)?.(frame);
  });
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const call = <T,>(method: string, params: unknown = {}, timeoutMs = 60_000) =>
    new Promise<T>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      pending.set(id, (frame) => {
        clearTimeout(timer);
        pending.delete(id);
        if (frame.ok) resolve(frame.payload as T);
        else {
          const { message, code } = frame.error as { message: string; code: string };
          reject(Object.assign(new Error(message), { code }));
        }
      });
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  await call(Methods.AUTH_CONNECT, { token, clientKind: 'ui' });
  return {
    call,
    events,
    frames,
    close: () =>
      new Promise((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      }),
  };
}

export interface DeviceStackOptions {
  udid: string;
  serial: string;
  iosApp: string;
  port?: number;
}

/** A proof that died half-way leaves its app and marker, which the preflight rightly refuses. */
async function cleanSimulator(udid: string): Promise<{ name: string }> {
  await run('xcrun', ['simctl', 'uninstall', udid, PROBE_APP]);
  const read = async (variable: string) =>
    (await run('xcrun', ['simctl', 'getenv', udid, variable])).stdout.trim();
  const shared = await read('SIMULATOR_SHARED_RESOURCES_DIRECTORY');
  await rm(path.join(shared, '.farmslot-isolation-marker'), { force: true });
  return { name: await read('SIMULATOR_DEVICE_NAME') };
}

/** Native hosts outlive the process that launched them; their state path names this stack only. */
async function stopNativeHosts(root: string): Promise<void> {
  const { stdout } = await run('pgrep', ['-f', path.join(root, 'native')]).catch(
    // pgrep exits 1 when nothing matches.
    () => ({ stdout: '' }),
  );
  for (const pid of stdout.split('\n').filter(Boolean)) process.kill(Number(pid), 'SIGTERM');
}

/** A node this proof SIGKILLed leaves its idb_companion, which only the next node would stop. */
async function stopOrphanCompanions(root: string): Promise<void> {
  const { stdout } = await run('ps', ['-axo', 'pid=,args=']);
  for (const line of stdout.split('\n')) {
    if (!line.includes(`--grpc-domain-sock ${root}/`)) continue;
    process.kill(Number(line.trim().split(' ')[0]), 'SIGTERM');
  }
}

export async function startDeviceStack(options: DeviceStackOptions) {
  const simulator = await cleanSimulator(options.udid);
  const root = await mkdtemp('/tmp/fs-devstack-');
  const at = (name: string) => path.join(root, name);
  for (const key of Object.keys(process.env))
    if (/^(FARMSLOT_|GATEWAY_|TMUX)/.test(key)) delete process.env[key];
  const env = {
    FARMSLOT_ROOT: WORKTREE,
    FARMSLOT_HOME: at('home'),
    FARMSLOT_POOL_DIR: at('pool'),
    FARMSLOT_PROJECTS_DIR: at('projects'),
    FARMSLOT_RUNS_DIR: at('runs'),
    FARMSLOT_NATIVE_STATE_DIR: at('native'),
  };
  Object.assign(process.env, env, {
    NODE_TEST_CONTEXT: '1',
    FARMSLOT_TEST_STATUS_FILE: at('status.json'),
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    TMUX_TMPDIR: at('tmux'),
  });
  const write = async (name: string, value: unknown) => {
    await mkdir(path.dirname(at(name)), { recursive: true });
    await writeFile(at(name), JSON.stringify(value));
  };
  await mkdir(at('tmux'), { recursive: true });
  await write('projects/proof/project.json', projectConfig(options.iosApp));
  const pool = poolConfig(root, options.udid, simulator.name, options.serial);
  await write(`pool/${MACHINE}.json`, pool);
  for (const id of Object.values(SLOT)) {
    const repo = at(`repos/${id}`);
    await mkdir(repo, { recursive: true });
    await run('git', ['init', '-q', '-b', 'main', repo]);
  }
  const statusRow = (slot: string, runId: string) => ({
    slot,
    machine: MACHINE,
    project: 'proof',
    platform: slot === SLOT.android ? 'android' : 'ios',
    lifecycle: 'busy',
    phase: 'working',
    agent: 'idle',
    slot_epoch: 1,
    current_run_id: runId,
  });

  const { createGatewayAuthRuntime } = await import('../../services/gateway/src/security/auth.js');
  const { createWebSocketServer, disposeServerResourceObservations } =
    await import('../../services/gateway/src/server.js');
  const { getNode } = await import('../../services/gateway/src/fleet/machine-registry.js');
  const { createRun, updateRun } = await import('../../services/gateway/src/runs/store.js');
  const { updateSlotStatus } = await import('../../services/gateway/src/core/state.js');
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: at('home') });
  const person = (displayName: string) => {
    const principal: Principal = auth.writer.createPrincipal({ type: 'person', displayName }, [
      { role: 'admin', scope: { kind: 'global' } },
    ]);
    // A browser signs in with `credential`; `signIn` is the device session it gets for it.
    const credential = auth.writer.issueCredential(principal.id, `${displayName} proof`).secret;
    const signIn = () =>
      auth.writer.exchangePersonCredential(credential, {
        deviceName: 'Device proof',
        deviceKind: 'cli',
      });
    return { principal, credential, signIn };
  };
  const people = { owner: person('Owner'), other: person('Other'), agents: person('Agents') };
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = people.agents.principal.id;
  const nodeToken = auth.writer.issueCredential(
    auth.writer.createPrincipal({ type: 'node', machine: MACHINE, displayName: MACHINE }, []).id,
    'Proof node',
  ).secret;

  const runs = Object.fromEntries(
    Object.values(SLOT).map((slotId) => {
      const created = createRun(
        {
          project: 'proof',
          flowType: 'dev',
          mode: 'interactive',
          devInteractiveProfile: 'lightweight',
          ticketOrPr: `DEV-${slotId}`,
          slotId,
          runner: 'claude',
          model: 'haiku',
          transport: 'native',
        },
        {
          nativeOwnerPrincipalId: people.agents.principal.id,
          createdByPrincipalId: people.owner.principal.id,
          createdByPrincipalGeneration: people.owner.principal.generation ?? 0,
        },
      );
      return [slotId, created.id];
    }),
  );
  await write('status.json', {
    checked_at: new Date().toISOString(),
    slots: Object.entries(runs).map(([slot, runId]) => statusRow(slot, runId)),
  });

  const listeners: Server[] = [];
  for (const port of Object.values(METRO)) {
    const listener = createTcpServer();
    await listen(listener, port);
    listeners.push(listener);
  }
  const http = createServer();
  const wss = createWebSocketServer(http, auth);
  const port = await listen(http, options.port ?? 0);
  const url = `ws://127.0.0.1:${port}/ws`;

  let nodeLog = '';
  const startNode = async () => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', path.join(WORKTREE, 'services/node/src/index.ts')],
      {
        cwd: WORKTREE,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: path.join(WORKTREE, 'services/node/tsconfig.json'),
          GATEWAY_URL: url,
          MACHINE_NAME: MACHINE,
          FARMSLOT_NODE_TOKEN: nodeToken,
          SCREEN_CONTROL_SOCKET: at('screen.sock'),
          // This node only serves devices; the gateway's own host runs any worker.
          FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: undefined,
          CAPTURE_HELPER_PATH: path.join(
            WORKTREE,
            'packages/capture-helper/.build/release/capture-helper',
          ),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk: Buffer) => (nodeLog += chunk.toString('utf8')));
    for (const deadline = Date.now() + 40_000; !getNode(MACHINE); ) {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error(`node:\n${nodeLog}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return child;
  };
  let node = await startNode();
  const stopNode = async (signal: NodeJS.Signals) => {
    if (node.exitCode !== null || node.signalCode !== null) return;
    const exited = new Promise((resolve) => node.once('exit', resolve));
    node.kill(signal);
    await exited;
  };

  return {
    root,
    url,
    auth,
    people,
    runs,
    updateRun,
    setSlotRun: (slotId: string, runId: string | null) =>
      updateSlotStatus(slotId, { current_run_id: runId }),
    nodeLog: () => nodeLog,
    /** An operator edits the pool so that this slot uses the simulator. */
    adoptSimulator: (slotId: string, udid: string) =>
      write(`pool/${MACHINE}.json`, {
        ...pool,
        slots: pool.slots.map((slot) =>
          slot.id === slotId
            ? { ...slot, resources: { ...slot.resources, 'ios-sim': { udid } } }
            : slot,
        ),
      }),
    async restartNode(signal: NodeJS.Signals) {
      const gone = getNode(MACHINE);
      await stopNode(signal);
      // Its socket closes a moment later: until then the old connection would pass for the new one.
      while (gone && getNode(MACHINE) === gone)
        await new Promise((resolve) => setTimeout(resolve, 25));
      node = await startNode();
    },
    async stop() {
      for (const socket of wss.clients) socket.close();
      await stopNode('SIGTERM');
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      for (const listener of listeners) listener.close();
      disposeServerResourceObservations();
      await stopNativeHosts(root);
      await stopOrphanCompanions(root);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

export type DeviceStack = Awaited<ReturnType<typeof startDeviceStack>>;
