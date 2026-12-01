import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { resolve } from 'node:path';

import type { Command } from 'commander';

import { credentialStorePath } from '@farmslot/credential-store';
import type { NodesListResult } from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { bold, cyan, dim, green, red } from '../colors.js';
import { resolveContext } from '../context.js';
import { isMachineMode } from '../envelope.js';
import {
  assertGatewayUrl,
  assertProfileName,
  DEFAULT_GATEWAY_PORT,
  type GatewayProfile,
  loadProfiles,
  loadProfilesOrExit,
  saveProfiles,
} from '../gateway-profiles.js';
import {
  type GatewayInstance,
  GatewayService,
  GatewayServiceError,
  type GatewayServiceStatus,
  type ServiceHost,
  systemServiceHost,
} from '../gateway-service.js';
import { resolveGatewayTls } from '../gateway-tls.js';
import { repoRoot } from '../onboarding/workspace.js';
import { isStdoutClosed, onStdoutClosed, OutputContext } from '../output.js';
import { withProgress } from '../progress.js';

interface GatewayHealthResult {
  status?: string;
  uptime?: number;
}

interface GatewayStatusResult {
  url: string;
  healthUrl: string;
  reachable: boolean;
  health?: GatewayHealthResult;
  nodes?: NodesListResult;
  error?: string;
}

function gatewayHealthUrl(wsUrl: string): string {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = '/health';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function readHealth(url: string, timeoutMs: number): Promise<GatewayHealthResult> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          reject(new Error(`HTTP ${res.statusCode ?? 'unknown'}`));
          return;
        }
        try {
          resolve(JSON.parse(body) as GatewayHealthResult);
        } catch (err) {
          reject(new Error(`Invalid health response: ${(err as Error).message}`));
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function formatUptime(seconds: number | undefined): string {
  if (seconds == null) return '-';
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function formatGatewayStatus(result: GatewayStatusResult): string {
  if (!result.reachable) {
    return [
      `${bold('Gateway:')} ${red('DOWN')}`,
      `${dim('URL:')} ${result.url}`,
      `${dim('Health:')} ${result.healthUrl}`,
      result.error ? red(result.error) : undefined,
    ]
      .filter(Boolean)
      .join('\n');
  }
  const lines = [
    `${bold('Gateway:')} ${green('OK')}`,
    `${dim('URL:')} ${result.url}`,
    `${dim('Health:')} ${result.healthUrl}`,
    `${dim('Uptime:')} ${formatUptime(result.health?.uptime)}`,
  ];
  if (result.nodes) {
    lines.push(`${dim('Nodes:')} ${green(String(result.nodes.nodes.length))}`);
    if (result.nodes.nodes.length > 0) {
      lines.push(
        `${dim('Connected:')} ${result.nodes.nodes.map((node) => cyan(node.machine)).join(', ')}`,
      );
    }
  }
  if (result.error) lines.push(`${dim('RPC:')} ${red(result.error)}`);
  return lines.join('\n');
}

export function registerGatewayCommand(program: Command): void {
  const gateway = program.command('gateway').description('Gateway management');

  gateway
    .command('status')
    .description('Show Gateway health and connected node count')
    .action(async (_opts: unknown, cmd: Command) => {
      const opts = cmd.optsWithGlobals();
      const { client, output, target } = resolveContext(cmd);
      const url = target.url;
      const timeoutMs = Number(opts.timeout);
      const healthUrl = gatewayHealthUrl(url);
      try {
        const health = await withProgress(
          `Probing ${url}`,
          () => readHealth(healthUrl, timeoutMs),
          !isMachineMode(output),
        );
        try {
          const nodes = await withProgress(
            'Loading nodes',
            () => client.call<NodesListResult>('nodes.list'),
            !isMachineMode(output),
          );
          const result: GatewayStatusResult = { url, healthUrl, reachable: true, health, nodes };
          if (output.json) output.writeJson(result);
          else output.write(`${formatGatewayStatus(result)}\n`);
        } catch (rpcErr) {
          const result: GatewayStatusResult = {
            url,
            healthUrl,
            reachable: true,
            health,
            error: `nodes.list failed: ${
              rpcErr instanceof Error ? rpcErr.message : String(rpcErr)
            }`,
          };
          if (output.json) output.writeJson(result);
          else output.error(formatGatewayStatus(result));
          process.exit(1);
        }
      } catch (err) {
        const result: GatewayStatusResult = {
          url,
          healthUrl,
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
        };
        if (output.json) output.writeJson(result);
        else output.error(formatGatewayStatus(result));
        process.exit(1);
      }
    });

  registerProfileSubcommands(gateway);
  registerServiceSubcommands(gateway);
}

/** Strip secrets for any output path — tokens never leave the store file. */
export function redactProfile(name: string, profile: GatewayProfile, active: string | undefined) {
  return {
    name,
    url: profile.url,
    active: name === active,
    authMode: profile.authMode ?? null,
    loggedIn: Boolean(profile.secret || profile.personSession),
  };
}

function registerProfileSubcommands(gateway: Command): void {
  gateway
    .command('add')
    .description('Add a named gateway profile')
    .argument('<name>', 'profile name (lowercase kebab-case)')
    // Positional URL: the global --url target flag is parsed at program level,
    // so a same-named subcommand option can never receive a value.
    .argument('<ws-url>', 'gateway WebSocket URL, e.g. wss://host:7777')
    .option('--use', 'make this the active profile')
    .action((name: string, url: string, opts: { use?: boolean }, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        assertProfileName(name);
        assertGatewayUrl(url);
        const profiles = loadProfiles();
        if (profiles.gateways[name]) {
          output.error(`profile '${name}' already exists — remove it first or pick another name`);
          process.exit(1);
        }
        profiles.gateways[name] = { url };
        if (opts.use || !profiles.active) profiles.active = name;
        saveProfiles(profiles);
        const entry = redactProfile(name, profiles.gateways[name], profiles.active);
        if (output.json) output.writeJson(entry);
        else {
          output.write(
            `${green('added')} ${name} ${dim(url)}${entry.active ? ` ${dim('(active)')}` : ''}\n` +
              `${dim(`next: farmslot login ${name}`)}\n`,
          );
        }
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  gateway
    .command('remove')
    .description('Remove a gateway profile')
    .argument('<name>', 'profile name')
    .action((name: string, _opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      if (!profiles.gateways[name]) {
        output.error(`profile '${name}' not found`);
        process.exit(1);
      }
      delete profiles.gateways[name];
      if (profiles.active === name) delete profiles.active;
      saveProfiles(profiles);
      if (output.json) output.writeJson({ removed: name });
      else output.write(`${green('removed')} ${name}\n`);
    });

  gateway
    .command('list')
    .description('List gateway profiles (secrets never shown)')
    .action((_opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      const entries = Object.entries(profiles.gateways).map(([name, profile]) =>
        redactProfile(name, profile, profiles.active),
      );
      if (output.json) {
        output.writeJson({ active: profiles.active ?? null, gateways: entries });
        return;
      }
      if (entries.length === 0) {
        output.write(
          `${dim('no profiles — add one with: farmslot gateway add <name> <ws-url>')}\n`,
        );
        return;
      }
      for (const entry of entries) {
        const marker = entry.active ? green('* ') : '  ';
        const auth = entry.loggedIn ? green(`${entry.authMode} (logged in)`) : dim('no credential');
        output.write(`${marker}${bold(entry.name)}  ${entry.url}  ${auth}\n`);
      }
    });

  gateway
    .command('use')
    .description('Set the active gateway profile')
    .argument('<name>', 'profile name')
    .action((name: string, _opts: unknown, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      const profiles = loadProfilesOrExit(output);
      if (!profiles.gateways[name]) {
        output.error(
          `profile '${name}' not found — add it with: farmslot gateway add ${name} <ws-url>`,
        );
        process.exit(1);
      }
      profiles.active = name;
      saveProfiles(profiles);
      if (output.json) output.writeJson({ active: name });
      else
        output.write(`${green('active profile:')} ${name} ${dim(profiles.gateways[name].url)}\n`);
    });
}

interface ServiceOptions {
  instance?: string;
  port?: string;
  host?: string;
}

function parseInstance(value: string | undefined): GatewayInstance {
  if (value === undefined || value === 'prod' || value === 'dev') return value ?? 'prod';
  throw new GatewayServiceError(`--instance must be prod or dev (got ${value})`);
}

/** --port, else the installed job's port, else GATEWAY_PORT, else the default. */
function installPort(service: GatewayService, opts: ServiceOptions): number {
  const port = Number(
    opts.port ?? service.installedPort() ?? process.env.GATEWAY_PORT ?? DEFAULT_GATEWAY_PORT,
  );
  if (!Number.isInteger(port) || port <= 0 || port > 65535)
    throw new GatewayServiceError(`invalid port: ${opts.port}`);
  return port;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Read-only check for whether the credential store at `home` is activated.
 * Never acquires credentials.lock or triggers schema migration before install is accepted.
 */
export function isGatewayHomeActivated(home: string): boolean {
  const storePath = credentialStorePath({ ...process.env, FARMSLOT_HOME: resolve(home) });
  if (!existsSync(storePath)) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'));
  } catch {
    throw new GatewayServiceError(`Unable to read credential store ${storePath}: not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new GatewayServiceError(`Unable to read credential store ${storePath}: invalid format`);
  }
  const activatedAt = (parsed as { activatedAt?: unknown }).activatedAt;
  return typeof activatedAt === 'string' && activatedAt.trim().length > 0;
}

export function resolveInstallHost(
  service: GatewayService,
  opts: ServiceOptions,
  activated: boolean,
): string {
  const raw =
    opts.host?.trim() || service.definition()?.host || (activated ? '0.0.0.0' : '127.0.0.1');
  const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (!activated && !LOOPBACK_HOSTS.has(host)) {
    throw new GatewayServiceError(
      `refusing to bind ${service.label} to ${host} before the credential store at ${service.home} is activated; use --host 127.0.0.1 or issue an admin credential first (farmslot credential bootstrap)`,
    );
  }
  return host;
}

/**
 * Pool and projects overrides of the installing shell. Onboarding registers packs and slots
 * where these point, so the service must read the same dirs; launchd starts with no shell env.
 */
export function farmPathOverrides(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    (['FARMSLOT_POOL_DIR', 'FARMSLOT_PROJECTS_DIR'] as const).flatMap((name) => {
      const value = env[name]?.trim();
      return value ? [[name, resolve(value)]] : [];
    }),
  );
}

function writeServiceStatus(output: OutputContext, verb: string, status: GatewayServiceStatus) {
  if (output.json) {
    output.writeJson({ action: verb, ...status });
    return;
  }
  const state = status.pid ? green(`running pid ${status.pid}`) : dim('not running');
  output.write(`${green(verb)} ${bold(status.label)} ${state}\n`);
  output.write(`  ${dim('plist')}  ${status.installed ? status.plist : dim('not installed')}\n`);
  output.write(`  ${dim('log')}    ${status.log}\n`);
}

/**
 * `farmslot gateway install|start|stop|restart|logs|uninstall`: the launchd lifecycle of the
 * compiled gateway (gateway-service.ts). Everything but install acts on the installed definition
 * (its port, bind and log). `host` is injectable for tests.
 */
export function registerServiceSubcommands(
  gateway: Command,
  host: () => ServiceHost = systemServiceHost,
  root: () => string = repoRoot,
): void {
  const action =
    (
      verb: string,
      run: (service: GatewayService, opts: ServiceOptions) => Promise<GatewayServiceStatus>,
    ) =>
    async (opts: ServiceOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        const home = resolve(farmslotHome());
        const service = new GatewayService(host(), parseInstance(opts.instance), home);
        writeServiceStatus(output, verb, await run(service, opts));
      } catch (err) {
        output.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    };
  const withInstance = (command: Command) =>
    command.option('--instance <instance>', 'service instance: prod (com.farmslot.gateway) or dev');

  withInstance(
    gateway
      .command('install')
      .description('Install and start the compiled gateway as a launchd service (macOS)')
      .option('--port <port>', 'gateway port (default: the installed service port, else 7777)')
      .option(
        '--host <host>',
        'listen address (default: installed host, 0.0.0.0 when activated, else 127.0.0.1)',
      ),
  ).action(
    action('installed', (service, opts) => {
      const tls = resolveGatewayTls({ ...process.env, FARMSLOT_HOME: service.home });
      const activated = isGatewayHomeActivated(service.home);
      const bindHost = resolveInstallHost(service, opts, activated);
      return service.install({
        instance: service.instance,
        root: root(),
        home: service.home,
        port: installPort(service, opts),
        host: bindHost,
        nodeBinary: process.execPath,
        env: {
          ...farmPathOverrides(process.env),
          ...(tls
            ? {
                FARMSLOT_GATEWAY_TLS_CERT: resolve(tls.certPath),
                FARMSLOT_GATEWAY_TLS_KEY: resolve(tls.keyPath),
                FARMSLOT_GATEWAY_TLS_PORT: String(tls.port),
              }
            : {}),
        },
      });
    }),
  );
  withInstance(gateway.command('start').description('Start the installed gateway service')).action(
    action('started', (service) => service.start()),
  );
  withInstance(
    gateway
      .command('stop')
      .description('Stop the gateway service and wait for its process to exit'),
  ).action(action('stopped', (service) => service.stop()));
  withInstance(gateway.command('restart').description('Restart the gateway service')).action(
    action('restarted', (service) => service.restart()),
  );
  withInstance(
    gateway.command('uninstall').description('Stop the gateway service and remove its plist'),
  ).action(action('uninstalled', (service) => service.uninstall()));

  withInstance(
    gateway
      .command('logs')
      .description('Print the gateway service log')
      .option('--lines <n>', 'lines to print', '100')
      .option('--follow', 'keep printing new lines'),
  ).action((opts: { instance?: string; lines: string; follow?: boolean }, cmd: Command) => {
    const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
    try {
      const service = new GatewayService(host(), parseInstance(opts.instance), farmslotHome());
      const lines = Number(opts.lines);
      if (!Number.isInteger(lines) || lines < 0)
        throw new GatewayServiceError(`--lines must be a whole number (got ${opts.lines})`);
      const { command, args } = service.logsCommand(lines, opts.follow === true);
      const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'inherit'] });
      let stoppedByStdoutClose = false;
      let drainListener: (() => void) | undefined;
      const clearDrainListener = () => {
        if (drainListener) {
          process.stdout.off('drain', drainListener);
          drainListener = undefined;
        }
      };
      const offStdoutClosed = onStdoutClosed(() => {
        stoppedByStdoutClose = true;
        clearDrainListener();
        child.kill('SIGTERM');
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stoppedByStdoutClose || isStdoutClosed()) return;
        if (!process.stdout.write(chunk) && child.stdout && !stoppedByStdoutClose) {
          child.stdout.pause();
          clearDrainListener();
          drainListener = () => {
            drainListener = undefined;
            if (!stoppedByStdoutClose && !isStdoutClosed()) {
              child.stdout?.resume();
            }
          };
          process.stdout.once('drain', drainListener);
        }
      });
      child.once('error', (error) => {
        clearDrainListener();
        offStdoutClosed();
        output.error(`tail failed to start: ${error.message}`);
        process.exitCode = 1;
      });
      child.once('exit', (code, signal) => {
        clearDrainListener();
        offStdoutClosed();
        if (stoppedByStdoutClose || signal === 'SIGPIPE') {
          process.exitCode = 0;
        } else {
          process.exitCode = code ?? 1;
        }
      });
    } catch (err) {
      output.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });
}
