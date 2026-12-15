// gateway-drain-command.ts: `farmslot gateway drain` and `--drain` on gateway stop/restart.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';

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
  runDrained,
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

/** The address a client dialing localhost:`port` reaches now, as a localhost profile would. */
async function localhostReaches(port: number): Promise<string | null> {
  const socket = connect({ host: 'localhost', port });
  try {
    await once(socket, 'connect');
    return socket.remoteAddress ?? null;
  } catch {
    // Nothing answers localhost on this port: its profile belongs to no listener here.
    return null;
  } finally {
    socket.destroy();
  }
}

/**
 * The credential for exactly the listener at `url`: its own profile, else, for a loopback
 * listener, the operator's localhost profile only when localhost reaches that same address.
 * Another listener on the port (IPv4 vs IPv6) never gets a credential paired with it.
 */
async function listenerCredential(url: string) {
  const own = resolveGatewayTarget({ url }).credential;
  const { hostname, port } = new URL(url);
  const address = hostname.replace(/^\[|\]$/g, '');
  if (own || !isLoopbackHost(address)) return own ?? null;
  if ((await localhostReaches(Number(port))) !== address) return null;
  return resolveGatewayTarget({ url: `ws://localhost:${port}` }).credential ?? null;
}

/**
 * A local service drain goes to the listener launchd's own process for that service serves:
 * draining a profile, an inherited URL or another process on the port and then stopping this
 * job would cut live work.
 */
async function serviceDrainClient(cmd: Command, service: GatewayService): Promise<GatewayClient> {
  const opts = cmd.optsWithGlobals();
  if (opts.url || opts.gateway)
    throw new Error(
      `--drain targets the installed ${service.label} service; drop --url/--gateway, they would drain another gateway`,
    );
  const url = await service.servingUrl();
  const credential = await listenerCredential(url);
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
  const holdId = randomUUID();
  const timeoutSec = parseDrainTimeout(opts.drainTimeout);
  const drained = await waitForDrain(call, 'gateway', timeoutSec, undefined, holdId);
  if (!output.json) output.write(`${green('drained')} gateway; no disruptive step in flight\n`);
  return runDrained(call, drained.expiresAt, run, holdId);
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
