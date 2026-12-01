import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import type { Command } from 'commander';

import {
  type CopilotConfigureParams,
  type CopilotConfigureResult,
  Events,
  Methods,
  type NodesListResult,
} from '@farmslot/protocol';

import { bold, dim, green, red, yellow } from '../colors.js';
import { GatewayClient, type GatewayConnection } from '../gateway-client.js';
import { DEFAULT_GATEWAY_PORT, resolveGatewayTarget } from '../gateway-profiles.js';
import { gatewayPlistPath, plistString, systemServiceHost } from '../gateway-service.js';
import {
  checkoutEnvHasNativeOwner,
  type InitOptions,
  type InitPrompts,
  InitUsageError,
  localDeployMachine,
  parseCopilotPreset,
  runInit,
} from '../onboarding/init.js';
import { repoRoot } from '../onboarding/workspace.js';
import { OutputContext } from '../output.js';

import { isGatewayHomeActivated } from './gateway.js';

interface InitCliOptions {
  nonInteractive?: boolean;
  yes?: boolean;
  pack?: string[];
  adopt?: string[];
  reference?: string;
  port: string;
  services?: boolean;
  setup?: boolean;
  open?: boolean;
  copilotAutostart?: boolean;
  copilotPreset?: string;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

async function clackPrompts(): Promise<InitPrompts> {
  const prompts = await import('@clack/prompts');
  const answer = <T>(value: T | symbol): T => {
    if (prompts.isCancel(value)) throw new InitUsageError('init cancelled');
    return value;
  };
  return {
    confirm: async (message, initialValue) =>
      answer(await prompts.confirm({ message, initialValue })),
    text: async (message, placeholder) =>
      answer(await prompts.text({ message, placeholder, defaultValue: '' })),
  };
}

/** Run this same CLI (same Node, loader flags and entry) with other arguments. */
function runSelf(args: string[]): { status: number; output: string } {
  const result = spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...args], {
    encoding: 'utf-8',
    env: process.env,
  });
  if (result.error) return { status: 1, output: result.error.message };
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

function runProgram(
  command: string,
  args: string[],
  env: Record<string, string>,
): { status: number; output: string } {
  const result = spawnSync(command, args, { encoding: 'utf-8', env: { ...process.env, ...env } });
  if (result.error) return { status: 1, output: result.error.message };
  return { status: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

/**
 * Subscribe first, then read nodes.list: a node already connected is in the snapshot, and one
 * connecting meanwhile still fires node.connected. One deadline bounds the reconnect, the call
 * and the wait, instead of a fresh RPC timeout per poll.
 */
export async function waitForNode(
  url: string,
  machine: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const target = resolveGatewayTarget({ url });
  const client = new GatewayClient({
    url: target.url,
    timeout: timeoutMs,
    credential: target.credential,
    // The gateway service was just (re)started and may not accept connections yet.
    reconnectWindowMs: timeoutMs,
  });
  let connection: GatewayConnection;
  try {
    connection = await client.connect(deadline);
  } catch (error) {
    // The deadline elapsed while the gateway was still starting: the node is not connected.
    if (deadline.aborted) return false;
    throw error;
  }
  try {
    return await new Promise<boolean>((settle, fail) => {
      const stops: Array<() => void> = [];
      const finish = (connected: boolean) => {
        for (const stop of stops) stop();
        settle(connected);
      };
      stops.push(
        connection.onEvent((frame) => {
          const payload = frame.payload as { machine?: unknown } | undefined;
          if (frame.event === Events.NODE_CONNECTED && payload?.machine === machine) finish(true);
        }),
        connection.onClose(() => fail(new Error(`gateway ${url} closed the connection`))),
      );
      const onDeadline = () => finish(false);
      deadline.addEventListener('abort', onDeadline, { once: true });
      stops.push(() => deadline.removeEventListener('abort', onDeadline));
      connection.call<NodesListResult>('nodes.list', {}, { timeoutMs }).then((list) => {
        if (list.nodes.some((node) => node.machine === machine)) finish(true);
      }, fail);
    });
  } finally {
    connection.close();
  }
}

async function configureGatewayCopilot(
  url: string,
  params: CopilotConfigureParams,
): Promise<{ ok: boolean; detail: string }> {
  const timeoutMs = 10_000;
  const target = resolveGatewayTarget({ url });
  const client = new GatewayClient({
    url: target.url,
    timeout: timeoutMs,
    credential: target.credential,
    reconnectWindowMs: timeoutMs,
  });
  let connection: GatewayConnection;
  try {
    connection = await client.connect(AbortSignal.timeout(timeoutMs));
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  try {
    const result = await connection.call<CopilotConfigureResult>(
      Methods.COPILOT_CONFIGURE,
      params,
      { timeoutMs },
    );
    const { session } = result;
    const mode = session.autostart
      ? `autostart (${session.autostartSafetyTier ?? 'sandboxed'})`
      : 'manual start';
    return { ok: true, detail: `${session.runner}/${session.model} · ${mode}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    connection.close();
  }
}

function gatewayNativeOwnerConfigured(): boolean {
  try {
    const plistPath = gatewayPlistPath(systemServiceHost(), 'prod');
    if (existsSync(plistPath)) {
      const plistText = readFileSync(plistPath, 'utf8');
      if (plistString(plistText, 'FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID')?.trim()) return true;
      const workingDir = plistString(plistText, 'WorkingDirectory')?.trim();
      if (workingDir && checkoutEnvHasNativeOwner(workingDir)) return true;
      return false;
    }
  } catch {
    // Fall back to process env and checkout .env when the launchd plist cannot be read.
  }
  if (process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim()) return true;
  return checkoutEnvHasNativeOwner(repoRoot());
}

function openUrl(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(opener, [url], { stdio: 'ignore', detached: true }).unref();
}

export function registerInitCommand(program: Command): void {
  program
    .command('init')
    .alias('setup')
    .description(
      'Guided setup: prerequisites, gateway service, project packs, readiness and Command Center URL',
    )
    .option('--non-interactive', 'never prompt; use flags only')
    .option('-y, --yes', 'accept defaults without prompting (same as --non-interactive)')
    .option('--pack <source>', 'project pack directory or git URL to add (repeatable)', collect, [])
    .option('--adopt <dir>', 'existing checkout to register as slot 1 (repeatable)', collect, [])
    .option('--reference <dir>', 'local checkout new slot clones borrow objects from')
    .option('--port <port>', 'gateway port', String(DEFAULT_GATEWAY_PORT))
    .option('--no-services', 'skip installing the launchd gateway service')
    .option('--no-setup', 'register packs without setup/build/preflight')
    .option('--open', 'open Command Center when the gateway service is running')
    .option('--copilot-autostart', 'enable always-on Co-Pilot autostart on the gateway')
    .option('--copilot-preset <preset>', 'Co-Pilot preset to apply (e.g. local-sparks-deepseek)')
    .action(async (opts: InitCliOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        output.error(`invalid --port: ${opts.port}`);
        process.exit(1);
      }
      let copilotPreset: InitOptions['copilotPreset'];
      if (opts.copilotPreset !== undefined) {
        try {
          copilotPreset = parseCopilotPreset(opts.copilotPreset);
        } catch (err) {
          output.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }
      const interactive =
        !opts.nonInteractive && !opts.yes && !output.json && Boolean(process.stdin.isTTY);
      const options: InitOptions = {
        interactive,
        packs: opts.pack ?? [],
        adopt: opts.adopt ?? [],
        reference: opts.reference,
        port,
        services: opts.services !== false,
        setup: opts.setup !== false,
        open: opts.open === true,
        ...(opts.copilotAutostart ? { copilotAutostart: true } : {}),
        ...(copilotPreset ? { copilotPreset } : {}),
      };
      const say = (text: string) => {
        if (!output.json) output.write(`${text}\n`);
      };
      try {
        const result = await runInit(options, {
          step: (title) => say(`\n${bold(title)}`),
          line: say,
          progress: {
            step: (s) =>
              say(`  ${green('[OK]')} ${s.label}${s.detail ? dim(`  ${s.detail}`) : ''}`),
            info: (msg) => say(dim(`  ${msg}`)),
            childOutputToStderr: output.json,
          },
          prompts: interactive ? await clackPrompts() : undefined,
          runCli: runSelf,
          run: runProgram,
          waitForNode,
          configureCopilot: configureGatewayCopilot,
          gatewayNativeOwnerConfigured,
          localMachine: localDeployMachine(),
          homeActivated: isGatewayHomeActivated,
          platform: process.platform,
          openUrl,
        });
        if (output.json) {
          output.writeJson(result);
        } else {
          for (const pack of result.packs) {
            for (const failure of pack.failures)
              say(`  ${red('[FAIL]')} ${pack.source}: ${failure}`);
          }
          const colour =
            result.status === 'green' ? green : result.status === 'yellow' ? yellow : red;
          say(
            `\n${colour(`readiness: ${result.status}`)}  ${dim(`workspace ${result.workspace}`)}`,
          );
          say(`Command Center: ${result.url}`);
        }
        if (!result.ok) process.exitCode = 1;
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
