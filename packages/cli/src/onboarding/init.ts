// onboarding/init.ts — engine for `farmslot init` (alias `farmslot setup`).
//
// 1. prerequisites and agent CLIs → 2. gateway service → 3. packs (adopt/clone, scaffold,
// requires readiness) → 4. Command Center URL. Prompts, child CLI calls and the browser are
// injected so the wizard runs the same code interactively and in tests.
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import {
  evaluateProjectsReadiness,
  nodeRequiresProbe,
  type ReadinessReport,
  type ReadinessStatus,
  type RequiresProbe,
  worstStatus,
} from '@farmslot/slot-config';

import { type AddProgress, type AddResult, projectAdd } from './add.js';
import { checkPrereqs, commandPath, type PrereqResult } from './prereqs.js';
import {
  homeWorkspace,
  initWorkspaceState,
  readState,
  resolveWorkspace,
  withWorkspaceLock,
  type Workspace,
} from './workspace.js';

/** init stops when one of these is missing; the rest are reported. */
const REQUIRED_PREREQS = ['node', 'git'];
const AGENT_CLIS = ['claude', 'codex', 'pi'];

export interface InitOptions {
  interactive: boolean;
  packs: string[];
  adopt: string[];
  reference?: string;
  port: number;
  /** false: skip the launchd gateway service (tests, CI, or manual `farmslot up`). */
  services: boolean;
  /** false: register packs without setup/build/preflight (`project add --no-setup`). */
  setup: boolean;
  open: boolean;
}

export interface InitPrompts {
  confirm(message: string, initial: boolean): Promise<boolean>;
  /** Empty answer means "none". */
  text(message: string, placeholder?: string): Promise<string>;
}

export interface InitIO {
  step(title: string): void;
  line(text: string): void;
  progress: AddProgress;
  prompts?: InitPrompts;
  /** Run this CLI with args (e.g. `gateway install`). */
  runCli(args: string[]): { status: number; output: string };
  /** Run another program (deploy-node.sh) with extra environment. */
  run(
    command: string,
    args: string[],
    env: Record<string, string>,
  ): { status: number; output: string };
  sleep(ms: number): Promise<void>;
  /** Whether the gateway home's credential store is activated (no solo-mode node admission). */
  homeActivated(home: string): boolean;
  platform: NodeJS.Platform;
  openUrl(url: string): void;
  probe?: RequiresProbe;
  /** Defaults to checkInitPrerequisites (spawns version and runner-auth probes). */
  prerequisites?: () => InitCheck[];
}

export interface InitCheck {
  name: string;
  status: ReadinessStatus;
  detail: string;
  fix?: string;
}

export interface InitPackResult {
  source: string;
  action?: AddResult['action'];
  slots: string[];
  failures: string[];
}

export interface InitResult {
  ok: boolean;
  status: ReadinessStatus;
  workspace: string;
  prerequisites: InitCheck[];
  services: InitCheck;
  /** Set when the gateway service was installed: the local node deployed next to it. */
  localNode?: InitCheck;
  packs: InitPackResult[];
  readiness: ReadinessReport;
  url: string;
}

function prereqCheck(result: PrereqResult): InitCheck {
  const required = REQUIRED_PREREQS.includes(result.name);
  return {
    name: result.name,
    status: result.ok ? 'green' : required ? 'red' : 'yellow',
    detail: result.detail,
    fix: result.hint,
  };
}

/**
 * Node, git and agent CLIs (claude / codex / pi). Init checks only that an agent executable
 * is on PATH: it has no structured sign-in signal, so sign-in stays unknown here.
 */
export function checkInitPrerequisites(): InitCheck[] {
  const checks = checkPrereqs().map(prereqCheck);
  const agents = AGENT_CLIS.map(
    (name): InitCheck =>
      commandPath(name)
        ? { name, status: 'green', detail: 'on PATH (sign-in not checked)' }
        : { name, status: 'yellow', detail: 'not found on PATH' },
  );
  const anyAgent = agents.some((agent) => agent.status === 'green');
  return [
    ...checks,
    ...agents,
    {
      name: 'agent CLI',
      status: anyAgent ? 'green' : 'red',
      detail: anyAgent
        ? 'at least one agent CLI is on PATH; sign in to it before dispatching runs'
        : 'no agent CLI on PATH',
      fix: anyAgent ? undefined : 'install claude, codex or pi and sign in',
    },
  ];
}

function installServices(options: InitOptions, io: InitIO): InitCheck {
  const name = 'gateway service';
  if (!options.services) {
    return {
      name,
      status: 'yellow',
      detail: 'skipped (--no-services)',
      fix: `farmslot up --port ${options.port}`,
    };
  }
  if (io.platform !== 'darwin') {
    return {
      name,
      status: 'yellow',
      detail: `skipped: the launchd service is macOS-only (${io.platform})`,
      fix: `farmslot up --port ${options.port}`,
    };
  }
  const install = io.runCli(['gateway', 'install', '--port', String(options.port)]);
  if (install.status !== 0) {
    return {
      name,
      status: 'red',
      detail: `farmslot gateway install exited ${install.status}: ${install.output.trim().split('\n').pop() ?? ''}`,
      fix: `farmslot gateway logs`,
    };
  }
  return { name, status: 'green', detail: `com.farmslot.gateway serving on port ${options.port}` };
}

const NODE_CONNECT_ATTEMPTS = 15;
const NODE_CONNECT_INTERVAL_MS = 2_000;

/**
 * Deploy the local node as its launchd service (deploy-node.sh, the same command `farmslot
 * update` prints) against the gateway init just installed, then wait for it in nodes.list.
 * A fresh home's gateway is in solo mode (unactivated store, loopback bind) and admits the node
 * without a token; an activated home needs a node credential the operator issues.
 */
async function installLocalNode(
  options: InitOptions,
  io: InitIO,
  ws: Workspace,
  home: string,
): Promise<InitCheck> {
  const name = 'local node';
  const machine = readState(ws)?.machine;
  if (!machine) return { name, status: 'red', detail: `no machine in ${ws.statePath}` };
  const script = join(ws.farmslotDir, 'scripts', 'deploy-node.sh');
  const deploy = `GATEWAY_PORT=${options.port} bash ${script} ${machine} 127.0.0.1 --home ${home}`;
  if (io.homeActivated(home)) {
    return {
      name,
      status: 'yellow',
      detail: `${home} is activated, so the node needs its own credential`,
      fix: `farmslot credential issue --principal node-${machine} --subject node --machine ${machine} --secret-file <private-file> && ${deploy} --node-token-file <private-file>`,
    };
  }
  const result = io.run('bash', [script, machine, '127.0.0.1', '--home', home, '--no-node-token'], {
    GATEWAY_PORT: String(options.port),
  });
  if (result.status !== 0) {
    return {
      name,
      status: 'red',
      detail: `deploy-node.sh exited ${result.status}: ${result.output.trim().split('\n').pop() ?? ''}`,
      fix: `${deploy} --no-node-token`,
    };
  }
  for (let attempt = 1; attempt <= NODE_CONNECT_ATTEMPTS; attempt++) {
    const status = io.runCli([
      '--url',
      `ws://localhost:${options.port}`,
      '--json',
      'node',
      'status',
    ]);
    if (status.status === 0 && connectedMachines(status.output).includes(machine)) {
      return { name, status: 'green', detail: `node ${machine} connected to port ${options.port}` };
    }
    if (attempt < NODE_CONNECT_ATTEMPTS) await io.sleep(NODE_CONNECT_INTERVAL_MS);
  }
  return {
    name,
    status: 'red',
    detail: `node ${machine} deployed but not connected after ${(NODE_CONNECT_ATTEMPTS * NODE_CONNECT_INTERVAL_MS) / 1000} s`,
    fix: `farmslot --url ws://localhost:${options.port} node status`,
  };
}

/** Machines in a `node status --json` (nodes.list) result. */
function connectedMachines(output: string): string[] {
  const parsed = JSON.parse(output) as { nodes?: Array<{ machine?: unknown }> };
  return (parsed.nodes ?? []).flatMap((node) =>
    typeof node.machine === 'string' ? [node.machine] : [],
  );
}

export class InitUsageError extends Error {}

interface PackChoice {
  source: string;
  adopt: string[];
}

async function choosePacks(options: InitOptions, io: InitIO): Promise<PackChoice[]> {
  if (!options.interactive || !io.prompts || options.packs.length > 0) {
    if (options.adopt.length > 0 && options.packs.length !== 1) {
      throw new InitUsageError('--adopt needs exactly one --pack');
    }
    return options.packs.map((source) => ({ source, adopt: options.adopt }));
  }
  const choices: PackChoice[] = [];
  for (;;) {
    const source = (
      await io.prompts.text('Project pack to add (directory or git URL, empty to finish)')
    ).trim();
    if (!source) break;
    const adopt: string[] = [];
    if (await io.prompts.confirm('Adopt an existing checkout of this pack’s repo?', false)) {
      const dir = (await io.prompts.text('Existing checkout directory')).trim();
      if (dir) adopt.push(dir);
    }
    choices.push({ source, adopt });
  }
  return choices;
}

/** The workspace init writes to: the install.sh workspace, else FARMSLOT_HOME (created). */
export function initWorkspace(): Workspace {
  const existing = resolveWorkspace();
  if (existing) return existing;
  const ws = homeWorkspace();
  mkdirSync(ws.root, { recursive: true, mode: 0o700 });
  return ws;
}

export async function runInit(options: InitOptions, io: InitIO): Promise<InitResult> {
  if (!options.interactive && options.adopt.length > 0 && options.packs.length !== 1) {
    throw new InitUsageError('--adopt needs exactly one --pack');
  }
  io.step('1/4 Prerequisites');
  const prerequisites = (io.prerequisites ?? checkInitPrerequisites)();
  for (const check of prerequisites) io.line(formatCheck(check));
  const ws = initWorkspace();
  const url = `http://localhost:${options.port}`;
  if (
    prerequisites.some((check) => check.status === 'red' && REQUIRED_PREREQS.includes(check.name))
  ) {
    const readiness = await evaluateProjectsReadiness(
      ws.projectsDir,
      io.probe ?? nodeRequiresProbe(),
      [],
    );
    return {
      ok: false,
      status: 'red',
      workspace: ws.root,
      prerequisites,
      services: { name: 'gateway service', status: 'yellow', detail: 'not attempted' },
      packs: [],
      readiness,
      url,
    };
  }
  withWorkspaceLock(ws, () => {
    if (!existsSync(ws.statePath)) {
      initWorkspaceState(ws, { source: { mode: 'local', path: ws.farmslotDir } });
    }
  });

  io.step('2/4 Gateway service');
  let installGateway = options.services;
  if (installGateway && options.interactive && io.prompts && io.platform === 'darwin') {
    installGateway = await io.prompts.confirm(
      `Install the gateway service on port ${options.port}?`,
      true,
    );
  }
  const services = installServices({ ...options, services: installGateway }, io);
  io.line(formatCheck(services));
  // The node follows the gateway it dials: same port, same effective FARMSLOT_HOME.
  const localNode =
    services.status === 'green'
      ? await installLocalNode(options, io, ws, resolve(farmslotHome()))
      : undefined;
  if (localNode) io.line(formatCheck(localNode));

  io.step('3/4 Project packs');
  const packs: InitPackResult[] = [];
  for (const { source, adopt } of await choosePacks(options, io)) {
    try {
      const result = projectAdd(source, ws, io.progress, {
        noSetup: !options.setup,
        adopt,
        reference: options.reference,
      });
      packs.push({ source, action: result.action, slots: result.slots, failures: result.failures });
    } catch (error) {
      // One pack's failure is reported in the result and the summary; init still finishes the
      // remaining packs and the readiness report, then exits non-zero.
      packs.push({
        source,
        slots: [],
        failures: [error instanceof Error ? error.message : String(error)],
      });
    }
  }
  const readiness = await evaluateProjectsReadiness(
    ws.projectsDir,
    io.probe ?? nodeRequiresProbe(),
  );
  for (const project of readiness.projects) {
    io.line(`${project.project}: ${project.status}`);
    for (const check of project.checks) {
      io.line(
        formatCheck({
          name: `${check.kind} ${check.name}`,
          status: check.status,
          detail: check.detail,
          fix: check.fix ?? check.hint,
        }),
      );
    }
  }
  if (readiness.projects.length === 0) io.line('no registered project declares requires');

  io.step('4/4 Command Center');
  io.line(url);
  if (options.open && services.status === 'green') io.openUrl(url);

  const status = worstStatus([
    ...prerequisites.map((check) => check.status),
    services.status,
    ...(localNode ? [localNode.status] : []),
    readiness.status,
    ...packs.map((pack): ReadinessStatus => (pack.failures.length > 0 ? 'red' : 'green')),
  ]);
  return {
    ok: status !== 'red',
    status,
    workspace: ws.root,
    prerequisites,
    services,
    ...(localNode ? { localNode } : {}),
    packs,
    readiness,
    url,
  };
}

const MARK: Record<ReadinessStatus, string> = { green: '[OK]  ', yellow: '[WARN]', red: '[FAIL]' };

export function formatCheck(check: InitCheck): string {
  return `  ${MARK[check.status]} ${check.name}  ${check.detail}${check.status !== 'green' && check.fix ? `\n         fix: ${check.fix}` : ''}`;
}
