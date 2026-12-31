// A disposable gateway and node for the computer-use canary: own home, pool, project, two slots
// and two runs. The gateway runs in this process, the node service in its own.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  computerUseRuntimeDir,
  type NodeComputerUseHealth,
  type NodeHealthAllResult,
} from '@farmslot/protocol';

import { GatewayClient, type GatewayConnection } from '../../../packages/cli/src/gateway-client.js';

import {
  cleanupOnExit,
  issueNodeCredential,
  listProcesses,
  poll,
  startReaper,
  stopProcess,
  writeJson,
} from './isolated-stack.mjs';
import { testGatewayIdentity } from '../../lib/test-gateway-identity-source.mjs';

export const MACHINE = 'computer-use-canary';
export const PROJECT = 'computer-use-canary';
export const CAPABILITY = 'mac-screen';
export const SLOTS = { a: 'computer-use-a', b: 'computer-use-b' } as const;

const action = (name: string) => ({
  kind: 'node-tool',
  tool: 'computer-use',
  profile: 'calculator',
  action: name,
});

const projectJson = (bundleIds: string[]) => ({
  name: PROJECT,
  default_branch: 'main',
  // Installing the driver ships it in the project's support bundle, which needs a QA flow.
  qa: {
    default_profile: 'smoke',
    profiles: [{ id: 'smoke', title: 'Smoke', template_id: 'qa/default' }],
  },
  computer_use: {
    calculator: {
      allowed_apps: bundleIds.map((bundle_id) => ({ bundle_id })),
      allowed_tools: ['launch_app', 'list_windows', 'get_window_state', 'click', 'press_key'],
      expires_after: '5m',
      idle_timeout: '2m',
    },
  },
  runtime_capabilities: {
    providers: {
      [CAPABILITY]: {
        label: 'Mac screen',
        version: '1',
        share_policy: 'exclusive',
        cost: {
          class: 'medium',
          resources: [
            { id: 'computer-use', kind: 'device', access: 'exclusive', scope: 'machine' },
          ],
        },
        actions: { acquire: action('start'), health: action('status'), release: action('stop') },
        release_effects: ['Stops the driver and the apps it launched.'],
      },
    },
  },
});

const DRIVER = '/CuaDriver.app/Contents/MacOS/cua-driver';
/** Drivers serving this user's socket, whoever started them; not a shell that mentions one. */
export const runningDrivers = () => {
  const socket = path.join(computerUseRuntimeDir(process.getuid?.() ?? 0), 'driver.sock');
  return listProcesses().filter(({ command }) => {
    const [executable, args] = command.split(' serve ');
    return executable.endsWith(DRIVER) && !executable.includes(' ') && args?.includes(socket);
  });
};

export interface ComputerUseStack {
  root: string;
  fixture: string;
  evidence: string;
  gateway: GatewayConnection;
  /** The gateway's WebSocket and the home that holds its accounts, for a browser to sign in. */
  url: string;
  home: string;
  runs: { a: string; b: string };
  repo(slot: keyof typeof SLOTS): string;
  health(): Promise<NodeComputerUseHealth | undefined>;
  /** Where the node reads the locked-screen receipt, inside its throwaway home. */
  receiptPath: string;
  /** Every node service this stack started, also ones that are gone. */
  nodePids: readonly number[];
  writeReceipt(): Promise<void>;
  /** Replace the driver hash in this gateway's copy of the pin; returns the undo. */
  breakPin(): Promise<() => Promise<void>>;
  connected(): boolean;
  dropNodeLink(): void;
  killNode(): Promise<void>;
  startNode(): Promise<void>;
  cleanup(): Promise<void>;
}

/** Install the pinned driver into the fixture, from `archive` or from its release URL. */
function installDriver(root: string, toolsDir: string, archive: string | undefined): void {
  execFileSync(
    process.execPath,
    [
      path.join(root, 'scripts/computer-use/install-cua-driver.mjs'),
      '--dest',
      toolsDir,
      ...(archive ? ['--archive', archive] : []),
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
}

export async function startComputerUseStack(options: {
  root: string;
  evidence: string;
  archive?: string;
  extraApps?: string[];
  /** `attended` needs a person's yes for each run, and both runs are then interactive. */
  policy?: 'dedicated' | 'attended';
}): Promise<ComputerUseStack> {
  const { root, evidence, policy = 'dedicated' } = options;
  const fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'computer-use-')));
  const farm = path.join(fixture, 'farm');
  const home = path.join(fixture, 'home');
  const nodeRoot = path.join(fixture, 'node');
  const nodeHome = path.join(nodeRoot, 'home');
  const reaper = startReaper();
  // The slot page opens a terminal on the fixture's own tmux server. The full socket path keeps
  // this away from the user's server.
  const tmuxSocket = path.join(fixture, `tmux-${process.getuid?.() ?? 0}`, 'default');
  const killTerminals = ['tmux', '-S', tmuxSocket, 'kill-server'];
  reaper.command(killTerminals, process.env);
  reaper.path(fixture);
  let node: ChildProcess | undefined;
  const nodePids: number[] = [];
  let gateway: GatewayConnection | undefined;
  let closeGateway = async () => {};
  const cleanup = cleanupOnExit(async () => {
    gateway?.close();
    await stopProcess(node);
    await closeGateway();
    if (existsSync(tmuxSocket)) spawnSync('tmux', killTerminals.slice(1));
    await rm(fixture, { recursive: true, force: true });
    reaper.done();
  });

  for (const entry of ['packages', 'services', 'node_modules']) {
    await mkdir(farm, { recursive: true });
    await symlink(path.join(root, entry), path.join(farm, entry));
  }
  // A real copy: a support bundle rejects paths outside FARMSLOT_ROOT, and one check edits the pin.
  await cp(path.join(root, 'scripts'), path.join(farm, 'scripts'), { recursive: true });
  await writeFile(path.join(farm, 'CLAUDE.md'), '# Computer-use canary\n');
  const repo = (slot: keyof typeof SLOTS) => path.join(fixture, 'slots', slot);
  for (const slot of ['a', 'b'] as const) {
    await mkdir(repo(slot), { recursive: true });
    execFileSync('git', ['init', '-q', '--initial-branch=main', repo(slot)]);
  }
  await writeJson(
    path.join(farm, `projects/${PROJECT}/project.json`),
    projectJson(['com.apple.calculator', ...(options.extraApps ?? [])]),
  );
  await writeJson(path.join(farm, `pool/${MACHINE}.json`), {
    machine: MACHINE,
    host: '127.0.0.1',
    ssh_user: process.env.USER ?? 'operator',
    os: process.platform,
    project: PROJECT,
    platform: 'cli',
    env: { FARMSLOT_NODE_LINK_ENABLED: '1' },
    computer_use: { policy },
    slots: (['a', 'b'] as const).map((slot) => ({
      id: SLOTS[slot],
      enabled: true,
      repo: repo(slot),
      session: SLOTS[slot],
    })),
  });
  // Layout 2 keeps the node's code and state under its own home instead of ~/farmslot-node.
  await writeJson(path.join(nodeHome, 'config/instance.json'), { layout: 2, name: 'canary' });
  await symlink(path.join(root, 'scripts'), path.join(nodeHome, 'scripts'));
  await cp(path.join(farm, 'pool'), path.join(nodeHome, 'pool'), { recursive: true });
  installDriver(root, path.join(nodeHome, 'code/tools/cua-driver'), options.archive);

  for (const key of Object.keys(process.env))
    if (/^(FARMSLOT|GATEWAY)_|^TMUX|^MACHINE_NAME$|^SCREEN_CONTROL_SOCKET$/.test(key))
      delete process.env[key];
  Object.assign(process.env, {
    FARMSLOT_ROOT: farm,
    FARMSLOT_HOME: home,
    FARMSLOT_POOL_DIR: path.join(farm, 'pool'),
    FARMSLOT_PROJECTS_DIR: path.join(farm, 'projects'),
    FARMSLOT_RUNS_DIR: path.join(farm, 'runs'),
    FARMSLOT_GATEWAY_AUTH_MODE: 'token',
    TMUX_TMPDIR: fixture,
    FARMSLOT_DISABLE_ORCHESTRATION: '1',
    FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  });
  // Imported after the environment is set: these modules read it when they load.
  const { createGatewayAuthRuntime } =
    await import('../../../services/gateway/src/security/auth.js');
  const { registerGatewayStatusProcess } =
    await import('../../../services/gateway/src/projects/repo-root.js');
  const { createWebSocketServer, initServerGlobals } =
    await import('../../../services/gateway/src/server.js');
  const { createRun, updateRun } = await import('../../../services/gateway/src/runs/store.js');
  const { getNode } = await import('../../../services/gateway/src/fleet/machine-registry.js');

  registerGatewayStatusProcess();
  // Pushes fleet changes to every client, as the gateway's own entry point does.
  initServerGlobals();
  const server = createServer();
  const token = testGatewayIdentity(home);
  const sockets = createWebSocketServer(server, createGatewayAuthRuntime({ FARMSLOT_HOME: home }));
  closeGateway = async () => {
    for (const peer of sockets.clients) peer.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `ws://127.0.0.1:${address.port}`;
  process.env.GATEWAY_PORT = String(address.port);
  const connected = await new GatewayClient({
    url,
    credential: { token },
    timeout: 60_000,
  }).connect();
  gateway = connected;

  const run = (slot: keyof typeof SLOTS): string => {
    const { id } = createRun({
      project: PROJECT,
      flowType: 'dev',
      mode: policy === 'attended' ? 'interactive' : 'autonomous',
      ticketOrPr: `CANARY-computer-use-${slot}`,
      slotId: SLOTS[slot],
    });
    updateRun(id, { status: 'monitoring', slotId: SLOTS[slot] });
    return id;
  };
  const runs = { a: run('a'), b: run('b') };
  await writeJson(path.join(farm, '.farm-status.json'), {
    checked_at: new Date().toISOString(),
    slots: (['a', 'b'] as const).map((slot) => ({
      slot: SLOTS[slot],
      machine: MACHINE,
      platform: 'cli',
      project: PROJECT,
      enabled: true,
      dispatchable: true,
      ssh: 'OK',
      lifecycle: 'busy',
      phase: null,
      agent: 'working',
      branch: 'main',
      slot_epoch: 1,
      current_run_id: runs[slot],
    })),
  });
  const credential = await issueNodeCredential(connected, MACHINE, 'Computer-use canary node');
  const health = async () => {
    const { machines } = await connected.call<NodeHealthAllResult>('node.health.all', {});
    return machines.find((entry) => entry.machine === MACHINE)?.computerUse;
  };
  const pinFile = path.join(farm, 'scripts/computer-use/cua-driver.pin.json');
  const receiptPath = path.join(nodeHome, 'state/computer-use/locked-screen.json');

  const startNode = async () => {
    const log = openSync(path.join(evidence, 'node.log'), 'a', 0o600);
    node = spawn(
      process.execPath,
      [
        '--import',
        path.join(root, 'node_modules/tsx/dist/loader.mjs'),
        path.join(root, 'services/node/src/index.ts'),
      ],
      {
        cwd: nodeRoot,
        detached: true,
        stdio: ['ignore', log, log],
        env: {
          ...process.env,
          FARMSLOT_ROOT: '',
          FARMSLOT_HOME: nodeHome,
          FARMSLOT_NODE_TOKEN: credential.secret,
          GATEWAY_URL: url,
          MACHINE_NAME: MACHINE,
          SCREEN_CONTROL_SOCKET: path.join(fixture, 'screen.sock'),
          TSX_TSCONFIG_PATH: path.join(root, 'services/node/tsconfig.json'),
        },
      },
    );
    closeSync(log);
    reaper.group(node.pid);
    if (node.pid) nodePids.push(node.pid);
    await poll(
      'the canary node to report its screen',
      async () => {
        if (node?.exitCode !== null) throw new Error('The canary node exited; see node.log');
        return health();
      },
      45_000,
      100,
    );
  };

  return {
    root,
    fixture,
    evidence,
    gateway: connected,
    url,
    home,
    runs,
    repo,
    health,
    receiptPath,
    nodePids,
    async writeReceipt() {
      const pin = JSON.parse(await readFile(pinFile, 'utf8')) as { executableSha256: string };
      await writeJson(receiptPath, {
        sha256: pin.executableSha256,
        osBuild: execFileSync('/usr/bin/sw_vers', ['-buildVersion'], { encoding: 'utf8' }).trim(),
        // Not a real result: nobody locked this Mac. It exists only in this throwaway home.
        at: 'canary-fixture',
      });
    },
    async breakPin() {
      const original = await readFile(pinFile, 'utf8');
      const pin = JSON.parse(original) as { executableSha256: string };
      const wrong = `${pin.executableSha256.slice(0, -1)}${pin.executableSha256.endsWith('0') ? '1' : '0'}`;
      await writeFile(pinFile, JSON.stringify({ ...pin, executableSha256: wrong }));
      return () => writeFile(pinFile, original);
    },
    connected: () => getNode(MACHINE)?.ws.readyState === 1,
    dropNodeLink() {
      const socket = getNode(MACHINE)?.ws;
      assert(socket, 'the canary node is connected');
      socket.terminate();
    },
    async killNode() {
      assert(node?.pid);
      const exited = once(node, 'exit');
      process.kill(node.pid, 'SIGKILL');
      await exited;
    },
    startNode,
    cleanup,
  };
}
