// gateway-drain-command.ts: `farmslot gateway drain` and `--drain` on gateway stop/restart.
import type { Command } from 'commander';

import { green } from '../colors.js';
import { resolveContext } from '../context.js';
import { GatewayClient } from '../gateway-client.js';
import { DEFAULT_GATEWAY_PORT, resolveGatewayTarget } from '../gateway-profiles.js';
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
  'targets --url/--gateway when given, else the --instance service port, else the active profile';

/** An explicit --instance means that local service; an explicit gateway target always wins. */
function drainClient(cmd: Command, service: GatewayService | undefined): GatewayClient {
  const opts = cmd.optsWithGlobals();
  if (!service || opts.url || opts.gateway) return resolveContext(cmd).client;
  const port = service.installedPort() ?? DEFAULT_GATEWAY_PORT;
  const target = resolveGatewayTarget({ url: `ws://localhost:${port}` });
  return new GatewayClient({
    url: target.url,
    timeout: Number(opts.timeout),
    credential: target.credential,
  });
}

export function withDrainOptions(command: Command): Command {
  return command
    .option(
      '--drain',
      `wait for in-flight prepare/dispatch/review/publish steps first; ${TARGET_NOTE}`,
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
  const call = gatewayDrainCall(drainClient(cmd, opts.instance ? service : undefined));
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
      `Hold new disruptive steps and wait until none is in flight; ${TARGET_NOTE}. Monitoring runs and Chat stay live.`,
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
          drainClient(cmd, opts.instance ? serviceFor(opts.instance) : undefined),
        );
        const status = opts.cancel
          ? await call('cancel')
          : await waitForDrain(call, 'gateway', parseDrainTimeout(opts.drainTimeout), opts.reason);
        if (output.json) output.writeJson(status);
        else
          output.write(
            opts.cancel
              ? `${green('undrained')} gateway; admissions reopened${describeBlockers(status)}\n`
              : `${green('drained')} gateway until ${status.expiresAt}; restart now or run: farmslot gateway drain --cancel\n`,
          );
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
