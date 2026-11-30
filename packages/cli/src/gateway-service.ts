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
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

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
  /** Optional process start identity (e.g. `ps -o lstart=`) to detect PID reuse across retries. */
  processStartTime?(pid: number): string | null;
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
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');

const sameRealPath = (a: string, b: string): boolean => {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p));
  return real(a) === real(b);
};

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
    FARMSLOT_PIN_GATEWAY_HOST: '1',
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

  /** Probe launchd for this job; distinguishes missing service (113) from real probe failures. */
  private probeJob(): { loaded: boolean; pid: number | null } {
    const printed = this.host.launchctl(['print', this.target]);
    if (printed.status === 0) {
      const match = /^\s*pid = (\d+)/m.exec(printed.stdout);
      return { loaded: true, pid: match ? Number(match[1]) : null };
    }
    if (
      printed.status === 113 ||
      /could not find service/i.test(`${printed.stderr}\n${printed.stdout}`)
    )
      return { loaded: false, pid: null };
    throw new GatewayServiceError(
      `launchctl print ${this.target} failed (exit ${printed.status}): ${(printed.stderr || printed.stdout).trim()}`,
    );
  }

  /** The job's pid from `launchctl print`, or null when it is not loaded or not running. */
  pid(): number | null {
    return this.probeJob().pid;
  }

  loaded(): boolean {
    return this.probeJob().loaded;
  }

  status(): GatewayServiceStatus {
    const probed = this.host.platform === 'darwin' ? this.probeJob() : { loaded: false, pid: null };
    return {
      label: this.label,
      plist: this.plist,
      log: this.logPath(),
      installed: existsSync(this.plist),
      loaded: probed.loaded,
      pid: probed.pid,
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
  private async withLabelClaim<T>(fn: () => Promise<T>): Promise<T> {
    this.assertLaunchd();
    mkdirSync(dirname(this.plist), { recursive: true });
    // One mutating lifecycle operation per label at a time, so concurrent install/uninstall/stop
    // cannot interleave plist replacement, rollback, or teardown.
    const claim = `${this.plist}.install-claim`;
    const owner = acquireInstallClaim(claim, this.label);
    try {
      return await fn();
    } finally {
      releaseInstallClaim(claim, owner);
    }
  }

  async install(config: GatewayServiceConfig): Promise<GatewayServiceStatus> {
    return this.withLabelClaim(() => this.replace(config));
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
    const siblingInstance: GatewayInstance = this.instance === 'prod' ? 'dev' : 'prod';
    const sibling = new GatewayService(this.host, siblingInstance, this.home);
    const siblingDef = sibling.definition();
    if (siblingDef && sameRealPath(siblingDef.root, config.root)) {
      const siblingRunsDir = plistString(readFileSync(sibling.plist, 'utf8'), 'FARMSLOT_RUNS_DIR');
      const nextRunsDir = config.env?.FARMSLOT_RUNS_DIR?.trim() || undefined;
      const isolatedRunsDirs =
        siblingRunsDir && nextRunsDir && !sameRealPath(siblingRunsDir, nextRunsDir);
      if (!isolatedRunsDirs)
        throw new GatewayServiceError(
          `${sibling.label} is already installed for ${siblingDef.root}; refusing to run two gateways against the same checkout run store. Uninstall ${sibling.label} or use a separate checkout`,
        );
    }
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
      await this.stopUnlocked();
    } catch (error) {
      // Nothing was replaced: the previous definition is still the installed one.
      rmSync(staged, { force: true });
      rmSync(kept, { force: true });
      throw error;
    }
    renameSync(staged, this.plist);
    try {
      const status = await this.startUnlocked();
      rmSync(kept, { force: true });
      return status;
    } catch (error) {
      try {
        await this.stopUnlocked();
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
        await this.startUnlocked();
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
    return this.withLabelClaim(() => this.startUnlocked(timeoutMs));
  }

  private async startUnlocked(timeoutMs = 30_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    const installed = this.definition();
    if (!installed)
      throw new GatewayServiceError(
        `${this.label} is not installed; run: farmslot gateway install`,
      );
    const lingering = this.lingeringPid();
    if (lingering !== null)
      throw new GatewayServiceError(
        `${this.label} previous process ${lingering} is still running after unload; wait for it to exit or run: farmslot gateway stop`,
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

  private get stoppingPidPath(): string {
    return `${this.plist}.stopping-pid`;
  }

  private writeStoppingPid(pid: number): void {
    mkdirSync(dirname(this.stoppingPidPath), { recursive: true });
    const startedAt = this.host.processStartTime?.(pid) ?? null;
    const staged = `${this.stoppingPidPath}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(staged, `${JSON.stringify({ pid, startedAt })}\n`, { mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, this.stoppingPidPath);
  }

  private lingeringPid(): number | null {
    if (!existsSync(this.stoppingPidPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.stoppingPidPath, 'utf8')) as {
        pid?: unknown;
        startedAt?: unknown;
      };
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        if (this.host.alive(parsed.pid)) {
          if (typeof parsed.startedAt === 'string' && this.host.processStartTime) {
            const currentStart = this.host.processStartTime(parsed.pid);
            if (currentStart !== null && currentStart !== parsed.startedAt) {
              rmSync(this.stoppingPidPath, { force: true });
              return null;
            }
          }
          return parsed.pid;
        }
      }
    } catch {
      // Unreadable stale marker; remove below.
    }
    rmSync(this.stoppingPidPath, { force: true });
    return null;
  }

  /**
   * Boot the job out and wait until launchd unloaded it and its process is gone (with it every
   * listener it held, on any address). The process identity is recorded atomically at
   * `<plist>.stopping-pid` before `bootout` so even an interrupted stop or unload timeout keeps
   * subsequent `stop`/`uninstall`/`start` calls waiting until the process actually exits.
   */
  async stop(timeoutMs = 20_000): Promise<GatewayServiceStatus> {
    return this.withLabelClaim(() => this.stopUnlocked(timeoutMs));
  }

  private async stopUnlocked(timeoutMs = 20_000): Promise<GatewayServiceStatus> {
    this.assertLaunchd();
    let pid = this.lingeringPid();
    const probed = this.probeJob();
    if (probed.loaded) {
      pid = probed.pid ?? pid;
      if (pid !== null) this.writeStoppingPid(pid);
      const out = this.host.launchctl(['bootout', this.target]);
      if (out.status !== 0 && this.loaded())
        throw new GatewayServiceError(
          `launchctl bootout ${this.target} failed (exit ${out.status}): ${(out.stderr || out.stdout).trim()}`,
        );
    } else if (pid === null) {
      return this.status();
    }
    const deadline = this.host.now() + timeoutMs;
    while (this.loaded() || (pid !== null && this.host.alive(pid))) {
      if (this.host.now() >= deadline) {
        throw new GatewayServiceError(
          this.loaded()
            ? `${this.label} is still loaded after launchctl bootout`
            : `${this.label} was unloaded but its process ${pid} is still running`,
        );
      }
      await this.host.sleep(250);
    }
    rmSync(this.stoppingPidPath, { force: true });
    return this.status();
  }

  async restart(): Promise<GatewayServiceStatus> {
    return this.withLabelClaim(async () => {
      await this.stopUnlocked();
      return this.startUnlocked();
    });
  }

  /**
   * Restart the job only if its definition still satisfies `predicate` (and is loaded) once the
   * per-label claim is held; returns null when skipped.
   */
  async restartIf(
    predicate: (installed: InstalledGateway) => boolean,
  ): Promise<GatewayServiceStatus | null> {
    return this.withLabelClaim(async () => {
      const installed = this.definition();
      if (!installed || !this.loaded() || !predicate(installed)) return null;
      await this.stopUnlocked();
      return this.startUnlocked();
    });
  }

  /** Stop the job and remove its definition; the log stays. */
  async uninstall(): Promise<GatewayServiceStatus> {
    return this.withLabelClaim(async () => {
      await this.stopUnlocked();
      rmSync(this.plist, { force: true });
      return this.status();
    });
  }

  /**
   * Uninstall the job only if its definition still satisfies `predicate` once the per-label claim
   * is held; returns whether it was uninstalled.
   */
  async uninstallIf(predicate: (installed: InstalledGateway) => boolean): Promise<boolean> {
    return this.withLabelClaim(async () => {
      const installed = this.definition();
      if (!installed || !predicate(installed)) return false;
      await this.stopUnlocked();
      rmSync(this.plist, { force: true });
      return true;
    });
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
  /** Test override: treat exactly these PIDs as alive instead of probing the OS process table. */
  livePids?: number[];
  /** Test override: map PID -> process start-time string for deterministic PID-reuse tests. */
  processStarts?: Record<number, string>;
  /** Test override: wall clock in milliseconds for the unreadable-claim grace window. */
  nowMs?: number;
}

const CLAIM_OWNER_GRACE_MS = 5_000;

// Serialize install-claim acquire, stale-reclaim and release inside a kernel fcntl.flock(LOCK_EX)
// on `<claim>.lock` (never unlinked, automatically released by the kernel on crash). Inside the
// lock a live claim is never moved or overwritten, and replacement publishes a complete
// `{ pid, token, processStart }` record atomically via staged write + os.replace so PID reuse by
// an unrelated process after a crash is recognized as stale and reclaimed cleanly.
const CLAIM_FLOCK_SCRIPT = `import errno, fcntl, json, os, subprocess, sys, time
req = json.loads(sys.argv[1])
op = req["op"]
claim = req["claim"]
lock_path = claim + ".lock"
grace_ms = req.get("graceMs", 5000)
live_pids = set(req["livePids"]) if req.get("livePids") is not None else None
process_starts = req.get("processStarts")
now_ms = req["nowMs"] if req.get("nowMs") is not None else time.time() * 1000.0

def is_alive(pid):
    if live_pids is not None:
        return pid in live_pids
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError as e:
        return e.errno != errno.ESRCH

def process_start(pid):
    if process_starts is not None:
        return process_starts.get(str(pid))
    if live_pids is not None:
        return None
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        out = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        if out.returncode != 0:
            return None
        val = out.stdout.strip()
        return val if val else None
    except Exception:
        return None

def parse_owner(raw):
    s = raw.strip()
    if not s:
        return None
    if s.startswith("{"):
        try:
            d = json.loads(s)
            if isinstance(d, dict) and isinstance(d.get("pid"), int) and d["pid"] > 0 and isinstance(d.get("token"), str) and d["token"]:
                pstart = d.get("processStart")
                return ("json", d["pid"], d["token"], pstart if isinstance(pstart, str) and pstart else None)
        except Exception:
            return None
        return None
    if s.isdigit():
        pid = int(s)
        if pid > 0:
            return ("pid", pid, None, None)
    if ":" in s:
        head = s.split(":", 1)[0].strip()
        if head.isdigit():
            pid = int(head)
            if pid > 0:
                return ("pid", pid, None, None)
    return None

def read_claim():
    try:
        st = os.stat(claim)
        with open(claim, "r", encoding="utf-8") as f:
            raw = f.read()
        return st, parse_owner(raw)
    except FileNotFoundError:
        return None, None

lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
try:
    os.fchmod(lock_fd, 0o600)
    fcntl.flock(lock_fd, fcntl.LOCK_EX)
    if op == "acquire":
        st, owner = read_claim()
        if st is not None:
            if owner is not None and is_alive(owner[1]):
                owner_start = owner[3]
                current_start = process_start(owner[1]) if owner_start is not None else None
                if owner_start is None or current_start is None or current_start == owner_start:
                    print(json.dumps({"status": "busy", "pid": owner[1]}))
                    sys.exit(0)
            if owner is None and (now_ms - st.st_mtime * 1000.0) < grace_ms:
                print(json.dumps({"status": "starting"}))
                sys.exit(0)
        new_owner = {"pid": req["pid"], "token": req["token"]}
        my_start = process_start(req["pid"])
        if my_start is not None:
            new_owner["processStart"] = my_start
        staged = claim + ".stage-" + req["token"]
        sfd = os.open(staged, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.fchmod(sfd, 0o600)
            os.write(sfd, (json.dumps(new_owner) + "\\n").encode("utf-8"))
            os.fsync(sfd)
        finally:
            os.close(sfd)
        try:
            os.replace(staged, claim)
        except Exception:
            try:
                os.unlink(staged)
            except FileNotFoundError:
                pass
            raise
        print(json.dumps({"status": "acquired"}))
    elif op == "release":
        st, owner = read_claim()
        if owner is not None and owner[0] == "json" and owner[2] == req["token"]:
            try:
                os.unlink(claim)
            except FileNotFoundError:
                pass
            print(json.dumps({"status": "released"}))
        else:
            print(json.dumps({"status": "kept"}))
finally:
    os.close(lock_fd)
`;

function runClaimFlock(request: Record<string, unknown>): { status: string; pid?: number } {
  const result = spawnSync('python3', ['-I', '-c', CLAIM_FLOCK_SCRIPT, JSON.stringify(request)], {
    encoding: 'utf8',
  });
  if (result.error)
    throw new GatewayServiceError(`install claim helper failed to start: ${result.error.message}`);
  if (result.status !== 0)
    throw new GatewayServiceError(
      `install claim helper failed (exit ${result.status}): ${(result.stderr || result.stdout).trim()}`,
    );
  return JSON.parse(result.stdout.trim()) as { status: string; pid?: number };
}

/**
 * Publish `claim` atomically with a complete `{ pid, token }` owner record under a kernel flock on
 * `<claim>.lock`. A live claim is never moved or touched; dead-owner and stale unreadable claims
 * are atomically replaced inside the lock.
 */
export function acquireInstallClaim(
  claim: string,
  label: string,
  options: InstallClaimOptions = {},
): InstallClaimOwner {
  const pid = options.pid ?? process.pid;
  const owner: InstallClaimOwner = { pid, token: `${pid}-${randomUUID()}` };
  const reply = runClaimFlock({
    op: 'acquire',
    claim,
    pid: owner.pid,
    token: owner.token,
    graceMs: CLAIM_OWNER_GRACE_MS,
    ...(options.livePids !== undefined ? { livePids: options.livePids } : {}),
    ...(options.processStarts !== undefined ? { processStarts: options.processStarts } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  if (reply.status === 'busy')
    throw new GatewayServiceError(
      `another install of ${label} is in progress (pid ${reply.pid}); wait for it to finish`,
    );
  if (reply.status === 'starting')
    throw new GatewayServiceError(`another install of ${label} is starting; wait for it to finish`);
  if (reply.status !== 'acquired')
    throw new GatewayServiceError(`could not claim ${claim}: unexpected reply ${reply.status}`);
  return owner;
}

/**
 * Release `claim` under the same kernel flock, only when its recorded token still matches
 * `owner.token`.
 */
export function releaseInstallClaim(claim: string, owner: InstallClaimOwner): void {
  runClaimFlock({ op: 'release', claim, token: owner.token });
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

function processStartTime(pid: number): string | null {
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  const started = result.stdout.trim();
  return started || null;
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
    processStartTime,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
