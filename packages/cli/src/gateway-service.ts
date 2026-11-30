// gateway-service.ts — the gateway as a supervised macOS launchd service (com.farmslot.gateway,
// or com.farmslot.gateway.dev for --instance dev), beside the node's com.farmslot.node.
// The job runs the compiled `node services/gateway/dist/index.js` (never TSX or a watcher) and
// writes stdout/stderr to <FARMSLOT_HOME>/logs/gateway.log. Reload follows
// scripts/lib/launchd-reload.sh: boot the job out, wait for the old process to go, enable and
// bootstrap it again (RunAtLoad starts it). Every launchctl call goes through ServiceHost, so
// tests drive the whole lifecycle against a mocked launchctl on any platform.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { compiledEntryPath, serviceBuildState } from './prod-runtime.js';

export type GatewayInstance = 'prod' | 'dev';

export interface LaunchctlResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** The machine the service lives on; production uses `systemServiceHost()`. */
export interface ServiceHost {
  platform: NodeJS.Platform;
  uid: number;
  launchAgentsDir: string;
  launchctl(args: string[]): LaunchctlResult;
  /** Whether the gateway answers GET /health on the port. */
  healthy(port: number): Promise<boolean>;
  /** Whether anything accepts TCP connections on the port. */
  portInUse(port: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

export interface GatewayServiceConfig {
  instance: GatewayInstance;
  /** The checkout whose compiled gateway runs. */
  root: string;
  home: string;
  port: number;
  host: string;
  nodeBinary: string;
  /** Extra environment for the job (TLS paths), beside port, host, home and PATH. */
  env?: Record<string, string>;
}

export interface GatewayServiceStatus {
  label: string;
  plist: string;
  log: string;
  installed: boolean;
  loaded: boolean;
  pid: number | null;
}

export class GatewayServiceError extends Error {}

export const gatewayServiceLabel = (instance: GatewayInstance): string =>
  instance === 'dev' ? 'com.farmslot.gateway.dev' : 'com.farmslot.gateway';

export const gatewayLogPath = (home: string): string => join(home, 'logs', 'gateway.log');

export const gatewayPlistPath = (host: ServiceHost, instance: GatewayInstance): string =>
  join(host.launchAgentsDir, `${gatewayServiceLabel(instance)}.plist`);

const xml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The launchd job definition (pure). */
export function renderGatewayPlist(config: GatewayServiceConfig): string {
  const label = gatewayServiceLabel(config.instance);
  const log = gatewayLogPath(config.home);
  const env: Record<string, string> = {
    GATEWAY_PORT: String(config.port),
    GATEWAY_HOST: config.host,
    FARMSLOT_HOME: config.home,
    PATH: [
      dirname(config.nodeBinary),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
    ].join(':'),
    ...config.env,
  };
  const envXml = Object.entries(env)
    .map(
      ([key, value]) => `        <key>${xml(key)}</key>\n        <string>${xml(value)}</string>\n`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xml(config.nodeBinary)}</string>
        <string>${xml(compiledEntryPath(config.root, 'gateway'))}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}    </dict>
    <key>WorkingDirectory</key>
    <string>${xml(config.root)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>StandardOutPath</key>
    <string>${xml(log)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(log)}</string>
    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>
</dict>
</plist>
`;
}

export class GatewayService {
  readonly label: string;
  readonly plist: string;
  readonly log: string;
  private readonly target: string;

  constructor(
    private readonly host: ServiceHost,
    readonly instance: GatewayInstance,
    readonly home: string,
  ) {
    this.label = gatewayServiceLabel(instance);
    this.plist = gatewayPlistPath(host, instance);
    this.log = gatewayLogPath(home);
    this.target = `gui/${host.uid}/${this.label}`;
  }

  private assertLaunchd(): void {
    if (this.host.platform !== 'darwin')
      throw new GatewayServiceError(
        `the gateway service uses macOS launchd; on ${this.host.platform} run the compiled gateway with: node services/gateway/dist/index.js`,
      );
  }

  /** The job's pid from `launchctl print`, or null when it is not loaded or not running. */
  pid(): number | null {
    const printed = this.host.launchctl(['print', this.target]);
    if (printed.status !== 0) return null;
    const match = /^\s*pid = (\d+)/m.exec(printed.stdout);
    return match ? Number(match[1]) : null;
  }

  /** The port the installed job definition serves, or null when none is installed. */
  installedPort(): number | null {
    if (!existsSync(this.plist)) return null;
    const match = /<key>GATEWAY_PORT<\/key>\s*<string>(\d+)<\/string>/.exec(
      readFileSync(this.plist, 'utf8'),
    );
    return match ? Number(match[1]) : null;
  }

  loaded(): boolean {
    return this.host.launchctl(['print', this.target]).status === 0;
  }

  status(): GatewayServiceStatus {
    const loaded = this.host.platform === 'darwin' && this.loaded();
    return {
      label: this.label,
      plist: this.plist,
      log: this.log,
      installed: existsSync(this.plist),
      loaded,
      pid: loaded ? this.pid() : null,
    };
  }

  /** Write the job definition for the compiled gateway and (re)start it. */
  async install(config: GatewayServiceConfig): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    const build = serviceBuildState(config.root, 'gateway');
    if (build !== 'current')
      throw new GatewayServiceError(
        `the compiled gateway is ${build === 'missing' ? 'not built' : 'stale'}; build it first: node scripts/build-dist-atomic.mjs ${config.root} @farmslot/gateway`,
      );
    if (!this.loaded() && (await this.host.portInUse(config.port)))
      throw new GatewayServiceError(
        `port :${config.port} is already in use by a process launchd does not manage; stop it (farmslot down) or pick another --port`,
      );
    mkdirSync(dirname(this.log), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.plist), { recursive: true });
    const staged = `${this.plist}.tmp-${process.pid}`;
    writeFileSync(staged, renderGatewayPlist(config), { mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, this.plist);
    await this.stop(config.port);
    return this.start(config.port);
  }

  /** Start the installed job and wait for /health. */
  async start(port: number, timeoutMs = 30_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    if (!existsSync(this.plist))
      throw new GatewayServiceError(
        `${this.label} is not installed; run: farmslot gateway install`,
      );
    if (this.loaded()) {
      // Loaded but stopped (or crash-looping): kickstart without -k starts it only if needed.
      const kicked = this.host.launchctl(['kickstart', this.target]);
      if (kicked.status !== 0)
        throw new GatewayServiceError(`launchctl kickstart failed: ${kicked.stderr.trim()}`);
    } else {
      this.host.launchctl(['enable', this.target]);
      let attempt = 1;
      for (;;) {
        const boot = this.host.launchctl(['bootstrap', `gui/${this.host.uid}`, this.plist]);
        if (boot.status === 0) break;
        if (attempt >= 5)
          throw new GatewayServiceError(
            `launchctl bootstrap failed after 5 attempts: ${boot.stderr.trim()}`,
          );
        attempt += 1;
        await this.host.sleep(1000);
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (!(await this.host.healthy(port))) {
      if (Date.now() >= deadline)
        throw new GatewayServiceError(
          `${this.label} did not become healthy on :${port}; see ${this.log}`,
        );
      await this.host.sleep(500);
    }
    return this.status();
  }

  /** Boot the job out and wait until launchd unloaded it and the port is released. */
  async stop(port: number, timeoutMs = 20_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    if (this.loaded()) this.host.launchctl(['bootout', this.target]);
    const deadline = Date.now() + timeoutMs;
    while (this.loaded() || (await this.host.portInUse(port))) {
      if (Date.now() >= deadline)
        throw new GatewayServiceError(
          `${this.label} stopped but :${port} is still in use; check for another gateway on that port`,
        );
      await this.host.sleep(250);
    }
    return this.status();
  }

  async restart(port: number): Promise<GatewayServiceStatus> {
    await this.stop(port);
    return this.start(port);
  }

  /** Stop the job and remove its definition; the log stays. */
  async uninstall(port: number): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    await this.stop(port);
    rmSync(this.plist, { force: true });
    return this.status();
  }

  /** The `tail` invocation that prints (or follows) the service log. */
  logsCommand(lines: number, follow: boolean): { command: string; args: string[] } {
    return { command: 'tail', args: ['-n', String(lines), ...(follow ? ['-F'] : []), this.log] };
  }
}

function healthOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    // Refused, unreachable or silent: nothing holds the port for clients.
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

export function systemServiceHost(): ServiceHost {
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    launchAgentsDir: join(homedir(), 'Library', 'LaunchAgents'),
    launchctl: (args) => {
      const result = spawnSync('launchctl', args, { encoding: 'utf8' });
      if (result.error)
        throw new GatewayServiceError(`launchctl failed to start: ${result.error.message}`);
      return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
    healthy: healthOnce,
    portInUse,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
