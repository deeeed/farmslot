// onboarding/slot-install.ts: register one slot and run the existing lifecycle scripts on it.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  effectiveSlotMode,
  parseProjectRequires,
  scaffoldRequiredFiles,
} from '@farmslot/slot-config';

import type { AddProgress } from './add.js';
import { AddError } from './pack-error.js';
import type { PoolConfig } from './pool-config.js';
import { registerProjectSlot } from './pool-update.js';
import { type Workspace, workspacePoolDir, type WorkspaceState } from './workspace.js';

/** spawnSync stdio config honoring the JSON-mode stdout contract. */
export function childStdio(progress: AddProgress): 'inherit' | [number, number, number] {
  return progress.childOutputToStderr ? [0, 2, 2] : 'inherit';
}

export function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; stdio?: 'inherit' | [number, number, number] },
): void {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: opts.stdio ?? 'inherit',
  });
  if (result.error) throw new AddError(`${cmd} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    throw new AddError(`${cmd} ${args.join(' ')} exited ${result.status} (cwd ${opts.cwd})`);
  }
}

export interface RegisteredProject {
  name: string;
  short: string;
  platform: string;
  repoUrl: string;
  defaultBranch: string;
  runtimeDir: string;
  preflight?: string;
  slots: number;
}

/** Copy missing required files from their samples; existing files are never touched. */
export function scaffoldProjectFiles(name: string, ws: Workspace, progress: AddProgress): void {
  const projectDir = join(ws.projectsDir, name);
  const config = JSON.parse(readFileSync(join(projectDir, 'project.json'), 'utf-8')) as {
    requires?: unknown;
  };
  const { requires } = parseProjectRequires(config.requires);
  if (!requires) return;
  const { created, existing } = scaffoldRequiredFiles(projectDir, requires);
  for (const file of created)
    progress.step({ label: `scaffolded ${name} file from sample`, detail: file });
  if (existing.length > 0) {
    progress.info(`kept ${existing.length} existing required file(s) in projects/${name}`);
  }
}

function numericResourcePort(
  slot: { resources?: Record<string, Record<string, unknown>> } | undefined,
  resource: string,
  field = 'port',
): number | null {
  const port = slot?.resources?.[resource]?.[field];
  return typeof port === 'number' ? port : null;
}

function isSlotDisabled(slot: { enabled?: boolean; mode?: string } | undefined): boolean {
  if (!slot) return false;
  const mode =
    slot.mode === 'dispatch' || slot.mode === 'custom' || slot.mode === 'disabled'
      ? slot.mode
      : undefined;
  return effectiveSlotMode({ enabled: slot.enabled, mode }) === 'disabled';
}

function writeBaselineRuntimeContext(
  { ws, pool, progress }: SlotInstallContext,
  registered: RegisteredProject,
  slotId: string,
  repoPath: string,
): void {
  const slot = pool.slots.find((entry) => entry.id === slotId);
  const gatewayPort = numericResourcePort(slot, 'dev-server');
  const metroPort = numericResourcePort(slot, 'dev-server', 'metro_port');
  const writer = join(ws.farmslotDir, 'scripts', 'write-runtime-context.sh');
  if (!existsSync(writer)) return;
  const runtimeContextPath = join(repoPath, registered.runtimeDir, 'agentic-runtime.json');
  if (existsSync(runtimeContextPath)) {
    progress.info(`slot ${slotId} runtime context preserved`);
    return;
  }
  const args = [
    writer,
    '--repo',
    repoPath,
    '--project',
    registered.name,
    '--slot-id',
    slotId,
    '--machine',
    pool.machine,
    '--runtime-owner',
    'farmslot',
    '--platform',
    registered.platform,
    '--runtime-dir',
    registered.runtimeDir,
    '--strict',
    'true',
  ];
  if (gatewayPort !== null) {
    const value = String(gatewayPort);
    args.push('--watcher-port', value, '--dev-server-port', value);
  }
  if (metroPort !== null) {
    args.push('--metro-port', String(metroPort));
  }
  run('bash', args, { cwd: ws.farmslotDir, stdio: childStdio(progress) });
  progress.step({ label: `slot ${slotId} runtime context wrote`, detail: registered.runtimeDir });
}

function lifecycleEnvironment(ws: Workspace, state: WorkspaceState): Record<string, string> {
  const paths = resolveFarmPaths({ role: 'gateway', checkoutRoot: ws.farmslotDir });
  return {
    FARMSLOT_HOME: paths.home,
    FARMSLOT_POOL_DIR: workspacePoolDir(ws, state),
    FARMSLOT_PROJECTS_DIR: paths.projects,
  };
}

export interface SlotInstallContext {
  ws: Workspace;
  state: WorkspaceState;
  poolPath: string;
  /** The caller's copy of the pool; every registration refreshes it from disk. */
  pool: PoolConfig;
  progress: AddProgress;
  /** Slots above this number start disabled. */
  activeSlots: number;
  noSetup: boolean;
}

/**
 * The existing lifecycle scripts own fixtures and hook expansion; never reimplement them.
 */
function runSlotScript({ ws, state, progress }: SlotInstallContext, args: string[]): void {
  run('bash', args, {
    cwd: ws.farmslotDir,
    env: lifecycleEnvironment(ws, state),
    stdio: childStdio(progress),
  });
}

function registerInPool(
  { poolPath, pool, state, progress, activeSlots }: SlotInstallContext,
  registered: RegisteredProject,
  n: number,
  repoPath: string,
): void {
  const session = `${registered.short}-${n}`;
  const slotId = `${pool.machine}-${session}`;
  const disabled = n > activeSlots;
  const registration = registerProjectSlot(
    poolPath,
    pool,
    {
      id: slotId,
      project: registered.name,
      platform: registered.platform,
      ...(disabled ? { enabled: false } : {}),
      repo: repoPath,
      session,
      branch: registered.defaultBranch,
    },
    registered.short,
    n,
  );
  if (registration.added) {
    progress.step({
      label: `slot ${slotId} registered${disabled ? ' (disabled)' : ''}`,
      detail: state.pool_file,
    });
  } else if (registration.backfilled.length > 0) {
    progress.step({
      label: `slot ${slotId} resources backfilled`,
      detail: registration.backfilled.join(', '),
    });
  } else {
    progress.info(`slot ${slotId} already in pool — left untouched`);
  }
}

/** Fixtures, setup and the preflight hook. `--no-setup` stops before build and preflight. */
function setUpSlot(
  context: SlotInstallContext,
  registered: RegisteredProject,
  slotId: string,
  repoPath: string,
): void {
  const { pool, progress, noSetup } = context;
  if (isSlotDisabled(pool.slots.find((slot) => slot.id === slotId))) {
    writeBaselineRuntimeContext(context, registered, slotId, repoPath);
    progress.info(`slot ${slotId} disabled — skipped fixtures/setup/preflight`);
    return;
  }
  runSlotScript(context, ['scripts/sync-fixtures.sh', '--slot', slotId]);
  progress.step({ label: `slot ${slotId} fixtures synced` });
  writeBaselineRuntimeContext(context, registered, slotId, repoPath);
  if (noSetup) {
    progress.info(`slot ${slotId} setup/preflight deferred (--no-setup)`);
    return;
  }
  runSlotScript(context, ['scripts/setup-slot.sh', slotId, registered.defaultBranch]);
  progress.step({ label: `slot ${slotId} setup complete` });
  if (registered.preflight) {
    runSlotScript(context, ['scripts/run-project-hook.sh', slotId, 'preflight']);
    progress.step({ label: `slot ${slotId} preflight hook ran` });
  }
}

/** Install slot `n` when `mutate`, then validate it unless setup is deferred. */
export function installSlot(
  context: SlotInstallContext,
  registered: RegisteredProject,
  n: number,
  repoPath: string,
  mutate: boolean,
): void {
  const { pool, progress, noSetup } = context;
  const slotId = `${pool.machine}-${registered.short}-${n}`;
  if (mutate) {
    registerInPool(context, registered, n, repoPath);
    setUpSlot(context, registered, slotId, repoPath);
  }
  if (noSetup || isSlotDisabled(pool.slots.find((slot) => slot.id === slotId))) return;
  runSlotScript(context, ['scripts/preflight-slot.sh', slotId]);
  progress.step({ label: `slot ${slotId} validated (preflight + health)` });
}
