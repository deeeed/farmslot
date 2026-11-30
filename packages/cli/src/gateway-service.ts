// gateway-service.ts — the gateway as a supervised macOS launchd service (com.farmslot.gateway,
// or com.farmslot.gateway.dev for --instance dev), beside the node's com.farmslot.node.
// The job runs the compiled `node services/gateway/dist/index.js` (never TSX or a watcher) and
// writes stdout/stderr to <FARMSLOT_HOME>/logs/gateway.log. Reload follows
// scripts/lib/launchd-reload.sh: boot the job out, wait for the old process to go, enable and
// bootstrap it again (RunAtLoad starts it). The installed plist is the record of what runs: its
// checkout (WorkingDirectory), home, port, bind and log. The service is up only when launchd's
// own process for the label holds the port and answers /health on that bind. Every launchctl
// and process probe goes through ServiceHost, so tests drive the lifecycle on any platform.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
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
  /** Whether GET /health on address:port answers 200. */
  healthy(address: string, port: number): Promise<boolean>;
  /** Every listening socket on the TCP port, on any local address, with its owner. */
  listeners(port: number): Listener[];
  /** Whether a process with this pid exists. */
  alive(pid: number): boolean;
  /** Milliseconds, for lifecycle deadlines. */
  now(): number;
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

/** A listening TCP socket: its owning process and the local address it is bound to. */
export interface Listener {
  pid: number;
  /** `*` for a wildcard bind, otherwise the IPv4 or IPv6 address. */
  address: string;
}

/** What an installed job definition runs, read back from its plist. */
export interface InstalledGateway {
  root: string;
  home: string;
  port: number;
  host: string;
  log: string;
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

/** The address that reaches a socket bound to `address`: loopback for a wildcard bind. */
export const probeAddress = (address: string): string =>
  address === '*' || address === '' || address === '0.0.0.0'
    ? '127.0.0.1'
    : address === '::'
      ? '::1'
      : address;

const xml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const unxml = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');

/** A `<key>key</key><string>…</string>` value of a launchd plist (this module's or deploy-node's). */
export function plistString(text: string, key: string): string | undefined {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(text);
  return match ? unxml(match[1]) : undefined;
}

/** Read back a job definition renderGatewayPlist wrote; null for any other plist. */
export function parseGatewayPlist(text: string): InstalledGateway | null {
  const root = plistString(text, 'WorkingDirectory');
  const home = plistString(text, 'FARMSLOT_HOME');
  const port = Number(plistString(text, 'GATEWAY_PORT'));
  const host = plistString(text, 'GATEWAY_HOST');
  const log = plistString(text, 'StandardOutPath');
  if (!root || !home || !Number.isInteger(port) || port <= 0 || host === undefined || !log)
    return null;
  return { root, home, port, host, log };
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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
  private readonly target: string;

  /** `home` locates the log only while nothing is installed; the installed plist names its own. */
  constructor(
    private readonly host: ServiceHost,
    readonly instance: GatewayInstance,
    readonly home: string,
  ) {
    this.label = gatewayServiceLabel(instance);
    this.plist = gatewayPlistPath(host, instance);
    this.target = `gui/${host.uid}/${this.label}`;
  }

  private assertLaunchd(): void {
    if (this.host.platform !== 'darwin')
      throw new GatewayServiceError(
        `the gateway service uses macOS launchd; on ${this.host.platform} run the compiled gateway with: node services/gateway/dist/index.js`,
      );
  }

  /** The installed definition, or null when none is installed. */
  definition(): InstalledGateway | null {
    if (!existsSync(this.plist)) return null;
    const installed = parseGatewayPlist(readFileSync(this.plist, 'utf8'));
    if (!installed)
      throw new GatewayServiceError(`${this.plist} is not a Farmslot gateway job definition`);
    return installed;
  }

  /** The port the installed job definition serves, or null when none is installed. */
  installedPort(): number | null {
    return this.definition()?.port ?? null;
  }

  /** The installed job's log, or where a job installed under `home` would write it. */
  logPath(): string {
    return this.definition()?.log ?? gatewayLogPath(this.home);
  }

  /** The job's pid from `launchctl print`, or null when it is not loaded or not running. */
  pid(): number | null {
    const printed = this.host.launchctl(['print', this.target]);
    if (printed.status !== 0) return null;
    const match = /^\s*pid = (\d+)/m.exec(printed.stdout);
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
      log: this.logPath(),
      installed: existsSync(this.plist),
      loaded,
      pid: loaded ? this.pid() : null,
    };
  }

  /**
   * Why the installed job is not serving, or null when it is: launchd's process for the label
   * listens on the installed port and answers /health on an address it is itself bound to. The
   * bind is read from the job's own sockets, not from the plist: the gateway's checkout .env can
   * override GATEWAY_HOST, and another process may hold a different address on the same port.
   */
  async notServing(installed: InstalledGateway): Promise<string | null> {
    const pid = this.pid();
    if (pid === null) return `launchd has no running ${this.label} process`;
    const own = this.host.listeners(installed.port).filter((socket) => socket.pid === pid);
    if (own.length === 0) return `pid ${pid} does not listen on :${installed.port}`;
    const addresses = [...new Set(own.map((socket) => probeAddress(socket.address)))];
    for (const address of addresses)
      if (await this.host.healthy(address, installed.port)) return null;
    return `pid ${pid} does not answer /health on ${addresses.map((a) => `${a}:${installed.port}`).join(', ')}`;
  }

  /**
   * Write the job definition for the compiled gateway and (re)start it. A replacement port held
   * by another process is refused before anything changes. The previous definition is kept at
   * `<plist>.previous` until the replacement serves; a replacement that does not is stopped and
   * the previous definition is put back, started again only if it was running before. When the
   * failed replacement cannot be stopped, the previous definition stays at `<plist>.previous`,
   * and every later install refuses until an operator restores or removes it.
   */
  async install(config: GatewayServiceConfig): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    mkdirSync(dirname(this.plist), { recursive: true });
    // One installer per label at a time, from the rollback check through replacement and
    // cleanup: a second one would read the first one's replacement as "previous".
    const claim = `${this.plist}.install-claim`;
    const owner = acquireInstallClaim(claim, this.label);
    try {
      return await this.replace(config);
    } finally {
      releaseInstallClaim(claim, owner);
    }
  }

  private async replace(config: GatewayServiceConfig): Promise<GatewayServiceStatus> {
    const build = serviceBuildState(config.root, 'gateway');
    if (build !== 'current')
      throw new GatewayServiceError(
        `the compiled gateway is ${build === 'missing' ? 'not built' : 'stale'}; build it first: node scripts/build-dist-atomic.mjs ${config.root} @farmslot/gateway`,
      );
    const kept = `${this.plist}.previous`;
    // A replacement that could not be stopped left its predecessor here: it is the recovery
    // definition until an operator resolves it, so nothing may overwrite it.
    if (existsSync(kept))
      throw new GatewayServiceError(
        `an earlier replacement of ${this.label} did not finish; its previous definition is kept at ${kept}. Restore it (mv ${kept} ${this.plist}) or remove it, then install again`,
      );
    const previous = existsSync(this.plist) ? readFileSync(this.plist, 'utf8') : null;
    const own = this.pid();
    const wasRunning = own !== null;
    const foreign = [
      ...new Set(
        this.host
          .listeners(config.port)
          .filter((socket) => socket.pid !== own)
          .map((socket) => socket.pid),
      ),
    ];
    if (foreign.length > 0)
      throw new GatewayServiceError(
        `port :${config.port} is held by pid ${foreign.join(', ')}, which ${this.label} does not run; ${previous ? 'the installed service is unchanged' : 'nothing was installed'}. Stop that process (farmslot down) or pick another --port`,
      );
    mkdirSync(dirname(gatewayLogPath(config.home)), { recursive: true, mode: 0o700 });
    const staged = `${this.plist}.tmp-${process.pid}`;
    writeFileSync(staged, renderGatewayPlist(config), { mode: 0o600 });
    chmodSync(staged, 0o600);
    if (previous !== null) writeFileSync(kept, previous, { mode: 0o600 });
    try {
      await this.stop();
    } catch (error) {
      // Nothing was replaced: the previous definition is still the installed one.
      rmSync(staged, { force: true });
      rmSync(kept, { force: true });
      throw error;
    }
    renameSync(staged, this.plist);
    try {
      const status = await this.start();
      rmSync(kept, { force: true });
      return status;
    } catch (error) {
      try {
        await this.stop();
      } catch (cleanupError) {
        throw new GatewayServiceError(
          `${message(error)}; stopping the failed replacement also failed: ${message(cleanupError)}${previous === null ? '' : `; the previous definition is kept at ${kept}`}`,
        );
      }
      if (previous === null) {
        rmSync(this.plist, { force: true });
        throw error;
      }
      renameSync(kept, this.plist);
      if (!wasRunning)
        throw new GatewayServiceError(
          `${message(error)}; the previous definition is restored, stopped as it was`,
        );
      try {
        await this.start();
      } catch (restoreError) {
        throw new GatewayServiceError(
          `${message(error)}; the previous definition is restored but did not start: ${message(restoreError)}`,
        );
      }
      throw new GatewayServiceError(
        `${message(error)}; the previous definition is restored and running`,
      );
    }
  }

  /** Start the installed job and wait until it serves (see notServing). */
  async start(timeoutMs = 30_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    const installed = this.definition();
    if (!installed)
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
    const deadline = this.host.now() + timeoutMs;
    for (let why = await this.notServing(installed); why; why = await this.notServing(installed)) {
      if (this.host.now() >= deadline)
        throw new GatewayServiceError(`${this.label} did not start: ${why}; see ${installed.log}`);
      await this.host.sleep(500);
    }
    return this.status();
  }

  /**
   * Boot the job out and wait until launchd unloaded it and its process is gone (with it every
   * listener it held, on any address). A refused bootout and a process that outlives the unload
   * fail with what launchctl or the process table said.
   */
  async stop(timeoutMs = 20_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    if (!this.loaded()) return this.status();
    const pid = this.pid();
    const out = this.host.launchctl(['bootout', this.target]);
    if (out.status !== 0 && this.loaded())
      throw new GatewayServiceError(
        `launchctl bootout ${this.target} failed (exit ${out.status}): ${(out.stderr || out.stdout).trim()}`,
      );
    const deadline = this.host.now() + timeoutMs;
    while (this.loaded() || (pid !== null && this.host.alive(pid))) {
      if (this.host.now() >= deadline)
        throw new GatewayServiceError(
          this.loaded()
            ? `${this.label} is still loaded after launchctl bootout`
            : `${this.label} was unloaded but its process ${pid} is still running`,
        );
      await this.host.sleep(250);
    }
    return this.status();
  }

  async restart(): Promise<GatewayServiceStatus> {
    await this.stop();
    return this.start();
  }

  /** Stop the job and remove its definition; the log stays. */
  async uninstall(): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    await this.stop();
    rmSync(this.plist, { force: true });
    return this.status();
  }

  /** The `tail` invocation that prints (or follows) the installed job's log. */
  logsCommand(lines: number, follow: boolean): { command: string; args: string[] } {
    return {
      command: 'tail',
      args: ['-n', String(lines), ...(follow ? ['-F'] : []), this.logPath()],
    };
  }
}

export interface InstallClaimOwner {
  pid: number;
  token: string;
}

export interface InstallClaimOptions {
  pid?: number;
  alive?: (pid: number) => boolean;
  now?: () => number;
  beforeReclaimRename?: () => void;
  beforeReleaseRename?: () => void;
}

type ObservedClaimOwner =
  | { kind: 'json'; pid: number; token: string }
  | { kind: 'pid'; pid: number };

const CLAIM_OWNER_GRACE_MS = 5_000;

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function parseClaimOwner(raw: string): ObservedClaimOwner | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown };
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.pid === 'number' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.token === 'string' &&
        parsed.token.length > 0
      ) {
        return { kind: 'json', pid: parsed.pid, token: parsed.token };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isInteger(pid) && pid > 0) return { kind: 'pid', pid };
  }
  return null;
}

function statAndReadClaim(file: string): { stat: Stats; owner: ObservedClaimOwner | null } | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    const owner = parseClaimOwner(readFileSync(fd, 'utf8'));
    return { stat, owner };
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sameObservedOwner(a: ObservedClaimOwner | null, b: ObservedClaimOwner | null): boolean {
  if (a === null || b === null) return a === null && b === null;
  if (a.kind !== b.kind || a.pid !== b.pid) return false;
  return a.kind === 'pid' || (b.kind === 'json' && a.token === b.token);
}

function restoreMovedClaim(movedPath: string, claim: string): void {
  try {
    linkSync(movedPath, claim);
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST')) throw error;
  } finally {
    rmSync(movedPath, { force: true });
  }
}

/**
 * Publish `claim` atomically with a complete `{ pid, token }` owner record via hard link so no
 * concurrent installer ever observes an empty claim file. A claim held by a dead process (or a
 * stale unreadable file past the grace window) is moved aside and verified by inode + owner before
 * deletion; if a contender replaced it meanwhile, the moved claim is restored intact.
 */
export function acquireInstallClaim(
  claim: string,
  label: string,
  options: InstallClaimOptions = {},
): InstallClaimOwner {
  const pid = options.pid ?? process.pid;
  const isAlive = options.alive ?? alive;
  const now = options.now ?? Date.now;
  const owner: InstallClaimOwner = { pid, token: `${pid}-${randomUUID()}` };
  const staged = `${claim}.stage-${owner.token}`;
  writeFileSync(staged, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  chmodSync(staged, 0o600);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        linkSync(staged, claim);
        return owner;
      } catch (error) {
        if (!isErrnoCode(error, 'EEXIST')) throw error;
      }
      const observed = statAndReadClaim(claim);
      if (!observed) continue;
      if (observed.owner && isAlive(observed.owner.pid))
        throw new GatewayServiceError(
          `another install of ${label} is in progress (pid ${observed.owner.pid}); wait for it to finish`,
        );
      if (!observed.owner && now() - observed.stat.mtimeMs < CLAIM_OWNER_GRACE_MS)
        throw new GatewayServiceError(
          `another install of ${label} is starting; wait for it to finish`,
        );
      options.beforeReclaimRename?.();
      const reclaimed = `${claim}.reclaim-${owner.token}-${attempt}`;
      try {
        renameSync(claim, reclaimed);
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) continue;
        throw error;
      }
      const moved = statAndReadClaim(reclaimed);
      const sameDeadClaim =
        moved !== null &&
        moved.stat.dev === observed.stat.dev &&
        moved.stat.ino === observed.stat.ino &&
        sameObservedOwner(moved.owner, observed.owner) &&
        (moved.owner
          ? !isAlive(moved.owner.pid)
          : now() - moved.stat.mtimeMs >= CLAIM_OWNER_GRACE_MS);
      if (!sameDeadClaim) {
        restoreMovedClaim(reclaimed, claim);
        if (moved?.owner && isAlive(moved.owner.pid))
          throw new GatewayServiceError(
            `another install of ${label} is in progress (pid ${moved.owner.pid}); wait for it to finish`,
          );
        continue;
      }
      rmSync(reclaimed, { force: true });
    }
    throw new GatewayServiceError(`could not claim ${claim}; another install of ${label} raced it`);
  } finally {
    rmSync(staged, { force: true });
  }
}

/**
 * Release `claim` only when it still belongs to `owner.token`. If another installer owns `claim`
 * at release time, restore it intact rather than deleting it.
 */
export function releaseInstallClaim(
  claim: string,
  owner: InstallClaimOwner,
  options: Pick<InstallClaimOptions, 'beforeReleaseRename'> = {},
): void {
  const current = statAndReadClaim(claim);
  if (!current?.owner || current.owner.kind !== 'json' || current.owner.token !== owner.token)
    return;
  options.beforeReleaseRename?.();
  const released = `${claim}.release-${owner.token}`;
  try {
    renameSync(claim, released);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return;
    throw error;
  }
  const moved = statAndReadClaim(released);
  if (moved?.owner && moved.owner.kind === 'json' && moved.owner.token === owner.token) {
    rmSync(released, { force: true });
    return;
  }
  restoreMovedClaim(released, claim);
}

function healthOnce(address: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: address, port, path: '/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    // Refused or unreachable: not serving yet.
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * The listening sockets on a TCP port from `lsof -F pn`: a `p<pid>` line per process, then an
 * `n<address>:<port>` line per socket. Only lsof's documented no-match (exit 1, no output)
 * means nothing listens; any other failure leaves ownership unknown and throws.
 */
export function parseLsofListeners(output: string): Listener[] {
  const listeners: Listener[] = [];
  let pid = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) {
      const name = line.slice(1);
      const host = name.slice(0, name.lastIndexOf(':'));
      listeners.push({ pid, address: host.replace(/^\[(.*)\]$/, '$1') });
    }
  }
  return listeners;
}

function listeners(port: number): Listener[] {
  const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pn'], {
    encoding: 'utf8',
  });
  if (result.error) throw new GatewayServiceError(`lsof failed to start: ${result.error.message}`);
  if (result.status === 1 && result.stdout === '' && result.stderr.trim() === '') return [];
  if (result.status !== 0)
    throw new GatewayServiceError(
      `cannot tell what listens on :${port}: lsof ${result.signal ? `was killed by ${result.signal}` : `exited ${result.status}`}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`,
    );
  return parseLsofListeners(result.stdout);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists under another user. ESRCH: gone.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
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
    listeners,
    alive,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
