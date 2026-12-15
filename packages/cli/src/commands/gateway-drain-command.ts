// gateway-drain-command.ts: `farmslot gateway drain` and `--drain` on gateway stop/restart.
import type { Command } from 'commander';

import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { green } from '../colors.js';
import { resolveContext } from '../context.js';
import { GatewayClient } from '../gateway-client.js';
import { resolveGatewayTarget } from '../gateway-profiles.js';
import type { GatewayService, GatewayServiceStatus } from '../gateway-service.js';
import type { OutputContext } from '../output.js';

import {
  DEFAULT_DRAIN_TIMEOUT_SEC,
  describeBlockers,
  gatewayDrainCall,
  parseDrainTimeout,
  waitForDrain,
} from './drain.js';

export interface DrainServiceOptions {
  instance?: string;
  drain?: boolean;
  drainTimeout?: string;
}

const TARGET_NOTE =
  'targets the installed --instance service (default prod), never the active profile or FARMSLOT_URL';
const STANDALONE_TARGET_NOTE =
  '--instance targets that local service through its own listener and cannot be combined with --url/--gateway; without it, --url/--gateway, else the active profile';

/**
 * A local service drain goes to the listener launchd's own process for that service serves:
 * draining a profile, an inherited URL or another process on the port and then stopping this
 * job would cut live work. A loopback listener may use the operator's localhost profile.
 */
async function serviceDrainClient(cmd: Command, service: GatewayService): Promise<GatewayClient> {
  const opts = cmd.optsWithGlobals();
  if (opts.url || opts.gateway)
    throw new Error(
      `--drain targets the installed ${service.label} service; drop --url/--gateway, they would drain another gateway`,
    );
  const url = await service.servingUrl();
  const { hostname, port } = new URL(url);
  const aliases = isLoopbackHost(hostname) ? [`ws://localhost:${port}`] : [];
  const credential =
    [url, ...aliases].map((u) => resolveGatewayTarget({ url: u }).credential).find(Boolean) ?? null;
  return new GatewayClient({ url, timeout: Number(opts.timeout), credential });
}

export function withDrainOptions(command: Command): Command {
  return command
    .option(
      '--drain',
      `wait for in-flight prepare/dispatch/review/publish/complete steps first; ${TARGET_NOTE}`,
    )
    .option(
      '--drain-timeout <sec>',
      `give up, cancel the drain and leave the service running after this many seconds (default ${DEFAULT_DRAIN_TIMEOUT_SEC})`,
    );
}

/** With --drain, the service action runs only after the gateway drained; failure cancels it. */
export async function drainThen(
  cmd: Command,
  service: GatewayService,
  opts: DrainServiceOptions,
  output: OutputContext,
  run: () => Promise<GatewayServiceStatus>,
): Promise<GatewayServiceStatus> {
  if (!opts.drain) return run();
  const call = gatewayDrainCall(await serviceDrainClient(cmd, service));
  await waitForDrain(call, 'gateway', parseDrainTimeout(opts.drainTimeout));
  if (!output.json) output.write(`${green('drained')} gateway; no disruptive step in flight\n`);
  try {
    return await run();
  } catch (error) {
    // The gateway may still be up: reopen admissions before reporting the failure.
    await call('cancel');
    throw error;
  }
}

export function registerGatewayDrainCommand(
  gateway: Command,
  serviceFor: (instance: string) => GatewayService,
): void {
  gateway
    .command('drain')
    .description(
      `Hold new disruptive steps and wait until none is in flight; ${STANDALONE_TARGET_NOTE}. Monitoring runs and Chat stay live.`,
    )
    .option('--instance <instance>', 'drain the local prod or dev gateway service')
    .option(
      '--drain-timeout <sec>',
      `fail and cancel the drain after this many seconds (default ${DEFAULT_DRAIN_TIMEOUT_SEC})`,
    )
    .option('--cancel', 'cancel an active drain and reopen admissions')
    .option('--reason <text>', 'recorded on the drain')
    .action(async (opts: DrainServiceOptions & { cancel?: boolean; reason?: string }, cmd) => {
      const { output } = resolveContext(cmd);
      try {
        const call = gatewayDrainCall(
          opts.instance
            ? await serviceDrainClient(cmd, serviceFor(opts.instance))
            : resolveContext(cmd).client,
        );
        const status = opts.cancel
          ? await call('cancel')
          : await waitForDrain(call, 'gateway', parseDrainTimeout(opts.drainTimeout), opts.reason);
        if (output.json) output.writeJson(status);
        else
          output.write(
            opts.cancel
              ? `${green('undrained')} gateway; admissions reopened${describeBlockers(status)}\n`
              : `${green('drained')} gateway until ${status.expiresAt}; restart now or run: farmslot gateway drain --cancel${opts.instance ? ` --instance ${opts.instance}` : ''}\n`,
          );
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
