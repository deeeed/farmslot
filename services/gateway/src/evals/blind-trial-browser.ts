import type { Run } from '@farmslot/protocol';

import {
  type ProjectVars,
  type RawProjectJson,
  resolveSlot,
  type SlotVars,
} from '../core/config.js';
import { expandTemplate } from '../core/hooks.js';
import { lazyImport } from '../core/lazy-import.js';
import { runtimeBootTimeoutMs } from '../core/project-timeouts.js';
import { shellQuote } from '../core/tmux.js';
import { execResourceCommand, type ResourceCommandExec } from '../fleet/resource-exec.js';
import { findUnresolvedPlaceholders, isSlotResourceConfigured } from '../fleet/resource-manager.js';
import { wrapWorkerShellCommand } from '../runners/launch-command.js';

import {
  type BlindTrialWorkerBoundary,
  blindTrialWorkerBoundary,
  withBlindTrialBoundary,
} from './blind-git.js';
import { verifyBlindTrialForDispatch } from './blind-trial.js';

const loadSourcesRuntime = lazyImport(() => import('../sources/runtime.js'));

/** How long a booted browser gets to answer on its CDP port. */
const READY_ATTEMPTS = 20;
const READY_INTERVAL_S = 0.5;

/** The slot browser resource whose boot hook starts the trial browser, if the project has one. */
export function blindTrialBrowserResource(
  projectJson: RawProjectJson,
  slotResources: Record<string, unknown> | undefined,
): { id: string; boot: string } | undefined {
  for (const [id, def] of Object.entries(projectJson.resources ?? {})) {
    const boot = def.hooks?.boot;
    if (def.type === 'browser' && boot && isSlotResourceConfigured(slotResources, id))
      return { id, boot };
  }
  return undefined;
}

/** Exits 0 once something on 127.0.0.1:port answers the CDP version endpoint. */
export function cdpReadyCommand(port: number, attempts: number, intervalSeconds: number): string {
  const probe = `curl -fsS --max-time 2 ${shellQuote(`http://127.0.0.1:${port}/json/version`)} >/dev/null 2>&1`;
  return `i=0; while [ "$i" -lt ${attempts} ]; do ${probe} && exit 0; i=$((i+1)); sleep ${intervalSeconds}; done; exit 1`;
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 600 ? `…${trimmed.slice(-600)}` : trimmed;
}

/**
 * Starts the trial browser on its capsule CDP port, or throws an infra reason.
 * `inBoundary` wraps a command exactly as the worker's own commands run, so
 * the probe also proves the worker can reach the port from inside its sandbox.
 */
export async function startBlindTrialBrowser(params: {
  port: number;
  slotPort?: string;
  boot: string;
  inBoundary: (command: string) => string;
  exec: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number; stderr: string; stdout: string }>;
  bootTimeoutMs: number;
  readyAttempts?: number;
  readyIntervalSeconds?: number;
}): Promise<'live' | 'started'> {
  const { port } = params;
  const attempts = params.readyAttempts ?? READY_ATTEMPTS;
  const interval = params.readyIntervalSeconds ?? READY_INTERVAL_S;
  const ready = async (tries: number) =>
    (
      await params.exec(
        params.inBoundary(cdpReadyCommand(port, tries, interval)),
        30_000 + tries * interval * 1000,
      )
    ).exitCode === 0;
  if (await ready(1)) return 'live';
  const booted = await params.exec(params.inBoundary(params.boot), params.bootTimeoutMs);
  const slot = params.slotPort
    ? ` The slot's own browser port ${params.slotPort} is outside the trial sandbox and cannot stand in.`
    : '';
  if (booted.exitCode !== 0)
    throw new Error(
      `Blind trial browser failed to start on its capsule CDP port ${port} (boot exit ${booted.exitCode}): ` +
        `${tail(booted.stderr) || tail(booted.stdout) || 'no output'}.${slot}`,
    );
  if (!(await ready(attempts)))
    throw new Error(
      `Blind trial browser boot exited 0 but nothing answers on its capsule CDP port ${port}.${slot}`,
    );
  return 'started';
}

export interface BlindTrialBrowserDeps {
  exec: ResourceCommandExec;
  slotResources: (slotId: string) => Promise<Record<string, unknown> | undefined>;
  withSlotSources: <T>(slotId: string, operation: () => Promise<T>) => Promise<T>;
}

const defaultDeps: BlindTrialBrowserDeps = {
  exec: execResourceCommand,
  slotResources: async (slotId) => (await resolveSlot(slotId)).slot.resources,
  withSlotSources: async (slotId, operation) =>
    (await loadSourcesRuntime()).withSlotSources(slotId, operation),
};

/**
 * A capsule trial's worker uses only its own browser on FARMSLOT_BLIND_CDP_PORT.
 * Prepare starts the slot browser outside the sandbox on the slot port, which
 * the boundary refuses, so the trial browser is started here, inside the
 * boundary, before the worker launches. A trial whose browser cannot start
 * fails at launch with that reason instead of leaving the worker to find out.
 */
export async function ensureBlindTrialBrowser(
  run: Pick<Run, 'domain'>,
  boundary: BlindTrialWorkerBoundary | undefined,
  launch: { vars: SlotVars; project: ProjectVars | undefined },
  deps: BlindTrialBrowserDeps = defaultDeps,
): Promise<'live' | 'started' | 'not-applicable'> {
  const port = boundary?.browserCdpPort;
  const { vars, project } = launch;
  if (!boundary || !port || !project) return 'not-applicable';
  const resource = blindTrialBrowserResource(
    project.projectJson,
    await deps.slotResources(vars.slotId),
  );
  if (!resource) return 'not-applicable';
  const boot = await deps.withSlotSources(vars.slotId, async () =>
    expandTemplate(resource.boot, vars, project, { cdp_port: String(port) }),
  );
  const unresolved = findUnresolvedPlaceholders(boot);
  if (unresolved.length)
    throw new Error(
      `Blind trial browser cannot start: resource '${resource.id}' boot leaves ${unresolved.join(', ')} unresolved.`,
    );
  return startBlindTrialBrowser({
    port,
    slotPort: vars.resourceVars.cdp_port,
    boot,
    inBoundary: (command) =>
      wrapWorkerShellCommand(withBlindTrialBoundary(command, boundary), {
        projectJson: project.projectJson,
        vars,
        projectVars: project,
        runDomain: run.domain,
      }),
    exec: (command, timeoutMs) => deps.exec(vars.slotId, vars.remoteRepo, command, timeoutMs),
    bootTimeoutMs: runtimeBootTimeoutMs(project.projectJson),
  });
}

/** Dispatch's last blind check: the isolation is intact and the trial browser answers. */
export async function verifyBlindTrialWorkerForDispatch(
  run: Run,
  retained: boolean,
  launch: { vars: SlotVars; project: ProjectVars | undefined },
): Promise<void> {
  await verifyBlindTrialForDispatch(run, retained, launch);
  if (!run.engineState?.evalExperiment) return;
  const browser = await ensureBlindTrialBrowser(run, blindTrialWorkerBoundary(run), launch);
  if (browser !== 'not-applicable')
    console.log(`[dispatch] blind trial ${run.id} browser ${browser} on its capsule CDP port`);
}
