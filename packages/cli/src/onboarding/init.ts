// onboarding/init.ts — engine for `farmslot init` (alias `farmslot setup`).
//
// 1. prerequisites and agent CLIs → 2. gateway service → 3. packs (adopt/clone, scaffold,
// requires readiness) → 4. Command Center URL. Prompts, child CLI calls and the browser are
// injected so the wizard runs the same code interactively and in tests.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  evaluateProjectsReadiness,
  nodeRequiresProbe,
  type ReadinessReport,
  type ReadinessStatus,
  type RequiresProbe,
  worstStatus,
} from '@farmslot/slot-config';

import { type AddProgress, type AddResult, projectAdd } from './add.js';
import { checkPrereqs, commandPath, detectRunners, type PrereqResult } from './prereqs.js';
import {
  homeWorkspace,
  initWorkspaceState,
  readState,
  resolveWorkspace,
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
  /** Set when the gateway service was installed: the node is a separate deploy. */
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

/** Node, git and agent CLIs (claude / codex / pi). */
export function checkInitPrerequisites(): InitCheck[] {
  const checks = checkPrereqs().map(prereqCheck);
  const runners = new Map(detectRunners().map((runner) => [runner.name, runner.status]));
  const agents = AGENT_CLIS.map((name): InitCheck => {
    const status = runners.get(name) ?? (commandPath(name) ? 'authenticated' : 'missing');
    return {
      name,
      status: status === 'authenticated' ? 'green' : 'yellow',
      detail:
        status === 'missing'
          ? 'not found on PATH'
          : status === 'inactive'
            ? 'on PATH but not signed in'
            : 'available',
    };
  });
  const anyAgent = agents.some((agent) => agent.status === 'green');
  return [
    ...checks,
    ...agents,
    {
      name: 'agent CLI',
      status: anyAgent ? 'green' : 'red',
      detail: anyAgent ? 'at least one agent CLI is ready' : 'no signed-in agent CLI',
      fix: anyAgent ? undefined : 'install and sign in to claude, codex or pi',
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
  if (!existsSync(ws.statePath)) {
    initWorkspaceState(ws, { source: { mode: 'local', path: ws.farmslotDir } });
  }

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
  // deploy-node.sh rsyncs code and installs its own LaunchAgent, so init names it instead of running it.
  const localNode: InitCheck | undefined =
    services.status === 'green'
      ? {
          name: 'local node',
          status: 'yellow',
          detail: 'not installed by init',
          fix: `bash ${join(ws.farmslotDir, 'scripts', 'deploy-node.sh')} ${readState(ws)?.machine ?? '<machine>'} --home ${ws.root}`,
        }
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
