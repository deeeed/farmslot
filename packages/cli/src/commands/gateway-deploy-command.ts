// gateway-deploy-command.ts: `farmslot gateway deploy`, which rebuilds the compiled gateway, node
// and Command Center UI of this checkout, each switched into place in one step, then restarts the
// installed gateway service when its process does not run the built gateway. The gateway reads the
// UI from disk on every request, so a UI-only change is live without a restart.
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Command } from 'commander';

import { bold, dim, green, yellow } from '../colors.js';
import {
  type GatewayService,
  GatewayServiceError,
  type GatewayServiceStatus,
  type InstalledGateway,
  sameRealPath,
} from '../gateway-service.js';
import { OutputContext } from '../output.js';
import {
  compiledEntryPath,
  SERVICE_PACKAGES,
  serviceBuildState,
  uiBuildState,
  uiDistIndex,
} from '../prod-runtime.js';

import { type DrainServiceOptions, drainThen, withDrainOptions } from './gateway-drain-command.js';

interface DeployOptions extends DrainServiceOptions {
  force?: boolean;
  restart?: boolean;
  skipUi?: boolean;
}

type BuildOutcome = 'rebuilt' | 'current';

interface DeployResult {
  action: 'deployed';
  root: string;
  gateway: BuildOutcome;
  node: BuildOutcome;
  ui: BuildOutcome | 'skipped';
  /** Why the gateway service was restarted, or null when it was not. */
  restarted: string | null;
  service: GatewayServiceStatus;
}

export interface GatewayDeployDeps {
  serviceFor: (instance: string | undefined) => GatewayService;
  root: () => string;
  /** Run a build script of the checkout to completion; throws when it fails. */
  build: (script: string, args: string[], root: string) => void;
  /** When a process started, in epoch milliseconds, or null when it cannot be read. */
  startedAt: (pid: number) => number | null;
}

/** Build output goes to stderr, so stdout carries only the result. */
export function runBuildScript(script: string, args: string[], root: string): void {
  const { error, status } = spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
    cwd: root,
    stdio: ['ignore', 2, 2],
  });
  if (error) throw new Error(`${script} failed to start: ${error.message}`);
  if (status !== 0) throw new Error(`${script} failed (exit ${status}); nothing was restarted`);
}

/** When the dist/ holding `entry` was last built, by the receipt each build writes; 0 when never. */
const builtAt = (entry: string): number =>
  statSync(join(dirname(entry), '.build-hash'), { throwIfNoEntry: false })?.mtimeMs ?? 0;

/** Why the service must restart to run the build in dist/, or null when it need not. */
function restartReason(
  status: GatewayServiceStatus,
  gateway: BuildOutcome,
  built: number,
  opts: DeployOptions,
  startedAt: GatewayDeployDeps['startedAt'],
): string | null {
  if (!status.installed) return null;
  if (opts.force || opts.restart) return `--${opts.restart ? 'restart' : 'force'}`;
  // A service the operator stopped stays stopped.
  if (!status.loaded) return null;
  // The process, not the outcome above, says what it runs: the build may have been made by hand or by a
  // deploy that failed before its restart, and someone may have restarted onto this one already.
  // The start is known to the second: one within the build's own second counts as after it.
  const started = status.pid === null ? null : startedAt(status.pid);
  if (started !== null && started + 1000 > built) return null;
  return gateway === 'rebuilt' ? 'gateway rebuilt' : 'its process predates the current build';
}

/**
 * Restart onto this checkout's build, checked again under the service lock: during the build or
 * the drain, someone may have stopped the service or installed it from another checkout.
 */
async function restartOnto(
  service: GatewayService,
  root: string,
  wasLoaded: boolean,
): Promise<GatewayServiceStatus> {
  const runsRoot = (installed: InstalledGateway) => sameRealPath(installed.root, root);
  const installed = service.definition();
  // Asked to restart a stopped service: start it.
  if (!wasLoaded && installed && runsRoot(installed)) return service.start();
  const status = await service.restartIf(runsRoot);
  if (status) return status;
  throw new GatewayServiceError(
    `${service.label} was stopped or reinstalled during the deploy and was left as it is; the build is done`,
  );
}

function assertRunsRoot(service: GatewayService, root: string): void {
  const installed = service.definition();
  if (installed && !sameRealPath(installed.root, root))
    throw new GatewayServiceError(
      `${service.label} runs ${installed.root}, not this checkout (${root}); deploy from that checkout`,
    );
}

async function deploy(
  cmd: Command,
  opts: DeployOptions,
  output: OutputContext,
  deps: GatewayDeployDeps,
): Promise<DeployResult> {
  const root = deps.root();
  const service = deps.serviceFor(opts.instance);
  // Both are known before the build, which takes about a minute.
  assertRunsRoot(service, root);
  if (!service.definition() && opts.restart)
    throw new GatewayServiceError(
      `${service.label} is not installed; run: farmslot gateway install`,
    );

  const force = opts.force ? ['--force'] : [];
  const track = (entry: string) => {
    const before = builtAt(entry);
    return (): BuildOutcome => (builtAt(entry) === before ? 'current' : 'rebuilt');
  };
  const gatewayEntry = compiledEntryPath(root, 'gateway');
  const gatewayOutcome = track(gatewayEntry);
  const nodeEntry = compiledEntryPath(root, 'node');
  const nodeOutcome = track(nodeEntry);
  const uiOutcome = track(uiDistIndex(root));
  deps.build('build-dist-atomic.mjs', [...force, root, ...Object.values(SERVICE_PACKAGES)], root);
  if (!opts.skipUi) deps.build('build-ui-atomic.mjs', [...force, root], root);

  for (const entry of [gatewayEntry, nodeEntry])
    if (!existsSync(entry))
      throw new Error(`${entry} is missing from its build; run again with --force`);
  const gateway = gatewayOutcome();
  let status = service.status();
  const restarted = restartReason(status, gateway, builtAt(gatewayEntry), opts, deps.startedAt);
  if (restarted) {
    // Reinstalled from another checkout during the build: not ours to drain either.
    assertRunsRoot(service, root);
    const { loaded } = status;
    const restart = () => restartOnto(service, root, loaded);
    status = await drainThen(cmd, service, opts, output, restart);
  }
  return {
    action: 'deployed',
    root,
    gateway,
    node: nodeOutcome(),
    ui: opts.skipUi ? 'skipped' : uiOutcome(),
    restarted,
    service: status,
  };
}

function serviceLine({ service, restarted }: DeployResult): string {
  if (restarted) return `restarted, pid ${service.pid} ${dim(`(${restarted})`)}`;
  if (!service.installed) return dim('not installed; run: farmslot gateway install');
  if (!service.loaded) return dim('stopped, left stopped; run: farmslot gateway start');
  return `not restarted, pid ${service.pid} ${dim('(already runs the current build)')}`;
}

function formatDeploy(result: DeployResult): string {
  const live = result.ui === 'rebuilt' && result.service.pid !== null;
  return [
    `${green('deployed')} ${bold(result.root)}`,
    `  ${dim('gateway')}  ${result.gateway}`,
    `  ${dim('node')}     ${result.node}`,
    `  ${dim('ui')}       ${result.ui}${live ? ', live now' : ''}`,
    `  ${dim('service')}  ${serviceLine(result)}`,
    '',
  ].join('\n');
}

export function registerGatewayDeployCommand(gateway: Command, deps: GatewayDeployDeps): void {
  withDrainOptions(
    gateway
      .command('deploy')
      .description(
        "Rebuild this checkout's gateway, node and Command Center UI without downtime, then restart the gateway service if it needs the new code",
      )
      .option('--instance <instance>', 'service instance: prod (com.farmslot.gateway) or dev')
      .option('--force', 'rebuild everything, even what is current, and restart')
      .option('--restart', 'restart the gateway service even when it runs the current build')
      .option('--skip-ui', 'do not build the Command Center UI'),
  ).action(async (opts: DeployOptions, cmd: Command) => {
    const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
    try {
      const result = await deploy(cmd, opts, output, deps);
      if (output.json) output.writeJson(result);
      else output.write(formatDeploy(result));
    } catch (err) {
      output.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });
}

/** What of the checkout a restarted gateway would run or serve is not built from its sources. */
function staleBuilds(root: string): string[] {
  const states = { gateway: serviceBuildState(root, 'gateway'), UI: uiBuildState(root) };
  return Object.entries(states).flatMap(([name, state]) =>
    state === 'current' ? [] : [`${name} ${state === 'missing' ? 'not built' : 'stale'}`],
  );
}

/** Restart without building, which could take a minute; name what a deploy would refresh. */
export async function restartInstalled(service: GatewayService): Promise<GatewayServiceStatus> {
  const root = service.definition()?.root;
  if (root) {
    const warn = (text: string) => process.stderr.write(`${yellow('warning:')} ${text}\n`);
    try {
      const stale = staleBuilds(root);
      if (stale.length > 0)
        warn(
          `${stale.join(', ')} in ${root}; restarting what is built. To build and go live: farmslot gateway deploy${service.instance === 'dev' ? ' --instance dev' : ''}`,
        );
    } catch (error) {
      // The check only advises: a checkout it cannot read must not block a restart.
      warn(
        `could not compare the build with ${root}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return service.restart();
}
