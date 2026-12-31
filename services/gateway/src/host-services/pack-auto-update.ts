// pack-auto-update.ts - Gateway idle scheduler and persistent maintenance guard
// for packs declaring `hooks.auto_update` in pack.json.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';

import * as proto from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import * as fh from '@farmslot/protocol/node/farmslot-home';
import * as slotConfig from '@farmslot/slot-config';

import { isGatewayDraining } from '../core/gateway-drain.js';
import { isGatewayShuttingDown } from '../core/gateway-shutdown.js';
import { GatewayMethodError } from '../core/method-error.js';
import { activePrepareSlots } from '../core/native-worker-exclusion.js';
import { getCachedFleet } from '../fleet/state.js';
import { getAllRuns } from '../runs/store.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import { RuntimeCapabilityStore } from '../runtime-capabilities/store.js';

import { autoUpdateCommand, installedWorkspace } from './installed-packs.js';
import {
  type GuardTiming,
  packChildEnv,
  ProcessGroupGuard,
  processStartedAt,
  writeAtomic,
} from './process-guard.js';

type BroadcastFn = (event: string, payload: unknown) => void;
const TIMING = { firstMs: 600_000, checkMs: 3_600_000 };
type Guard = {
  pack: string;
  pgid: number;
  startedAt: string;
  /** When the hook's process started, as the system reports it. */
  processStartedAt?: string;
  timeoutAt: string;
  stdoutFile: string;
  statusFile: string | null;
};
type State = {
  version: 1;
  active: Guard | null;
  packs: Record<string, proto.PersistedPackAutoUpdateRecord>;
};
type TimerHandle = ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;
export interface PackAutoUpdateOptions {
  enableScheduler?: boolean;
  workspaceRoot?: string;
  stateFile?: string;
  configFile?: string;
  env?: NodeJS.ProcessEnv;
  timing?: GuardTiming;
  now?: () => number;
  getRuns?: () => readonly Pick<proto.Run, 'id' | 'status'>[];
  getSlots?: () => readonly Parameters<typeof proto.slotBlocksPackAutoUpdate>[0][];
  hasActivePrepares?: () => boolean;
  hasHeldLeases?: () => Promise<boolean>;
  isDraining?: () => boolean;
  /** A project import or update is running; it and a pack hook write the same files. */
  isImporting?: () => boolean;
  onGuardCleared?: () => void;
}

const parseTail = (f: string | null) =>
  f && fs.existsSync(f)
    ? proto.parsePackAutoUpdateLine(fs.readFileSync(f, 'utf-8').slice(-65_536))
    : null;

async function defaultHasHeldLeases(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    return await getRuntimeCapabilityRegistry().hasHeldLeases();
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('not registered')) throw err;
    const snap = await new RuntimeCapabilityStore(
      currentFarmPaths('gateway', env).state.capabilityStore,
    ).load();
    return snap.leases.some((l) => l.state !== 'released' && l.state !== 'error');
  }
}

export class PackAutoUpdateManager {
  private state: State = { version: 1, active: null, packs: {} };
  private launching = false;
  private timers = new Set<TimerHandle>();
  private guard: ProcessGroupGuard | null = null;
  private nextScheduledAt: string | null = null;
  private readonly onProcessExit = () => this.stop();

  constructor(
    private readonly broadcast: BroadcastFn = () => {},
    private readonly opts: PackAutoUpdateOptions = {},
  ) {}

  private nowMs = () => this.opts.now?.() ?? Date.now();
  private env = () => this.opts.env ?? process.env;
  private paths() {
    const p = fh.packAutoUpdateStatePaths(this.env());
    return {
      state: this.opts.stateFile ?? p.stateFile,
      config:
        this.opts.configFile ?? (fs.existsSync(p.configFile) ? p.configFile : p.legacyConfigFile),
    };
  }
  loadConfig = () =>
    proto.parsePackAutoUpdateConfig(
      fh.readPackAutoUpdateJson(this.paths().config, (m) =>
        console.warn(`[pack-auto-update] ${m}`),
      ),
    );
  isMaintenanceActive = () => this.launching || this.state.active !== null;
  activePgid = () => this.state.active?.pgid ?? null;

  assertAdmissionOpen(): void {
    if (!this.isMaintenanceActive()) return;
    const p = this.state.active?.pack;
    throw new GatewayMethodError('FARM_UPDATING', `Updating farm${p ? ` (${p})` : ''}; retry soon`);
  }

  private resolveWorkspace(): string | null {
    if (this.opts.workspaceRoot) return path.resolve(this.opts.workspaceRoot);
    return installedWorkspace(this.env());
  }

  private discoverPacks() {
    const ws = this.resolveWorkspace();
    if (!ws) return [];
    type Installed = Record<string, { source: string; preferences?: proto.PackPreferences }>;
    let packs: Installed | undefined;
    try {
      packs = slotConfig.readWorkspaceState<{
        schema_version: number;
        packs?: Installed;
      }>(ws)?.packs;
    } catch (err) {
      console.warn(`[pack-auto-update] unreadable workspace state: ${(err as Error).message}`);
      return [];
    }
    return Object.entries(packs ?? {}).flatMap(([name, e]) => {
      if (typeof e?.source !== 'string' || !proto.allowsAutoUpdateHook(e.preferences)) return [];
      const packDir = fh.resolvePackCheckoutDir(ws, e.source);
      const command = autoUpdateCommand(packDir, name);
      return command ? [{ name, packDir, command, workspaceRoot: ws }] : [];
    });
  }

  private track<T extends TimerHandle>(t: T): T {
    return (t.unref(), this.timers.add(t), t);
  }

  start(): void {
    this.stop();
    const p = fh.readPackAutoUpdateJson<Partial<State>>(this.paths().state, (m) =>
      console.warn(`[pack-auto-update] invalid state: ${m}`),
    );
    this.state = {
      version: 1,
      active: p?.active ?? null,
      packs: p?.packs && typeof p.packs === 'object' ? { ...p.packs } : {},
    };
    process.once('exit', this.onProcessExit);
    this.rehydrateActiveGuard();
    if (this.opts.enableScheduler === false) return;
    const arm = (ms: number, repeat: boolean) => {
      this.nextScheduledAt = new Date(this.nowMs() + ms).toISOString();
      this.track(
        (repeat ? setInterval : setTimeout)(() => {
          this.nextScheduledAt = new Date(this.nowMs() + TIMING.checkMs).toISOString();
          void this.checkNow().catch((err) =>
            console.error('[pack-auto-update] scheduled check failed:', err),
          );
          if (!repeat) arm(TIMING.checkMs, true);
        }, ms),
      );
    };
    arm(TIMING.firstMs, false);
  }

  stop(): void {
    process.off('exit', this.onProcessExit);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.guard?.dispose();
    this.guard = null;
    this.nextScheduledAt = null;
  }

  private rehydrateActiveGuard(): void {
    const active = this.state.active;
    if (!active) return;
    this.guard = new ProcessGroupGuard(
      active.pgid,
      ({ code, signal, timedOut }) =>
        this.settleGuard(
          active,
          code,
          signal,
          timedOut,
          timedOut
            ? 'timeout after gateway restart'
            : 'exited without status after gateway restart',
        ),
      this.opts.timing,
    );
    this.guard.adopt(Date.parse(active.timeoutAt), this.nowMs, active.processStartedAt);
  }

  private readOutput(g: Guard): proto.ParsedPackAutoUpdateOutput | null {
    const parsedOut = parseTail(g.stdoutFile);
    if (parsedOut) return parsedOut;
    const parsedSib = parseTail(g.statusFile);
    return parsedSib && (!parsedSib.lastCheck || parsedSib.lastCheck >= g.startedAt)
      ? parsedSib
      : null;
  }

  private persist(pack: string, config = this.loadConfig()): void {
    writeAtomic(this.paths().state, this.state);
    this.broadcast(proto.Events.PACKS_AUTO_UPDATE_UPDATED, {
      updating: this.state.active !== null,
      activePack: this.state.active?.pack ?? null,
      pack: this.packStatus(pack, this.resolveWorkspace(), config, this.discoverPacks().length),
    });
  }

  private settleGuard(
    g: Guard,
    code: number | null,
    sig: NodeJS.Signals | null,
    timedOut: boolean,
    missingReason?: string,
  ): void {
    this.state.packs[g.pack] = proto.interpretPackAutoUpdateOutcome(
      code,
      sig,
      timedOut ? null : this.readOutput(g),
      this.state.packs[g.pack],
      new Date(this.nowMs()).toISOString(),
      timedOut,
      missingReason,
    );
    this.state.active = null;
    this.guard = null;
    this.persist(g.pack);
    this.opts.onGuardCleared?.();
  }

  private syncIdleBlocked(): boolean {
    const runs = (this.opts.getRuns ?? getAllRuns)();
    const slots = (this.opts.getSlots ?? (() => getCachedFleet()?.slots ?? []))();
    if (
      isGatewayShuttingDown() ||
      (this.opts.isDraining ?? isGatewayDraining)() ||
      this.opts.isImporting?.() ||
      this.state.active !== null ||
      (this.opts.hasActivePrepares ?? (() => activePrepareSlots.size > 0))() ||
      runs.some((r) => proto.ACTIVE_RUN_STATUSES.includes(r.status))
    )
      return true;
    const byId = new Map(runs.map((r) => [r.id, r]));
    return slots.some((s) => proto.slotBlocksPackAutoUpdate(s, byId));
  }

  async checkNow(options: { force?: boolean; pack?: string } = {}): Promise<boolean> {
    if (this.launching || this.state.active !== null) return false;
    const config = this.loadConfig();
    if (!config.enabled && !options.force) return false;
    const allPacks = this.discoverPacks();
    const nowMs = this.nowMs();
    const intervalMs = config.interval_hours * 3_600_000;
    const due = allPacks.find((p) => {
      if (options.pack && p.name !== options.pack) return false;
      if (options.force) return true;
      const last = this.state.packs[p.name]?.lastAttemptAt;
      return !last || !Number.isFinite(Date.parse(last)) || nowMs - Date.parse(last) >= intervalMs;
    });
    if (!due || this.syncIdleBlocked()) return false;
    this.launching = true;
    let spawned = false;
    try {
      if (await (this.opts.hasHeldLeases?.() ?? defaultHasHeldLeases(this.env()))) return false;
      if (this.syncIdleBlocked()) return false;
      this.spawnPackHook(due, config, Boolean(options.force), allPacks.length);
      spawned = this.state.active !== null;
      return true;
    } finally {
      this.launching = false;
      if (!spawned) this.opts.onGuardCleared?.();
    }
  }

  private resolveStatusFileFor(
    ws: string,
    pack: string,
    savedLog: string | null | undefined,
    packCount: number,
  ) {
    const sharedLog = path.resolve(ws, 'logs', 'auto-update.log');
    const saved = savedLog ? path.resolve(savedLog) : null;
    const otherLogs = Object.entries(this.state.packs)
      .filter(([o]) => o !== pack)
      .map(([, r]) => (r?.log ? path.resolve(r.log) : null));
    return fh.resolvePackAutoUpdateStatusFile(ws, savedLog, {
      allowWorkspaceFallback: packCount === 1 && !otherLogs.includes(sharedLog),
      sharedWithOtherPack: Boolean(saved && otherLogs.includes(saved)),
    });
  }

  private spawnPackHook(
    pack: { name: string; packDir: string; command: string; workspaceRoot: string },
    config: proto.PackAutoUpdateConfig,
    force: boolean,
    packCount: number,
  ) {
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const timeoutMs = config.timeout_minutes * 60_000;
    const stdoutFile = fh.packAutoUpdateStdoutFile(pack.name, this.paths().state);
    fs.mkdirSync(path.dirname(stdoutFile), { recursive: true });
    const fd = fs.openSync(stdoutFile, 'w', 0o600);
    const childEnv = packChildEnv({ ...this.env(), FARMSLOT_WORKSPACE: pack.workspaceRoot });
    const cmd = `${pack.command} --json --min-hours ${config.interval_hours}${force ? ' --force' : ''}`;
    let child;
    try {
      child = spawn('bash', ['-c', cmd], {
        cwd: pack.packDir,
        env: childEnv,
        detached: true,
        stdio: ['ignore', fd, 'ignore'],
      });
    } finally {
      fs.closeSync(fd);
    }
    const base = {
      ...proto.EMPTY_PACK_AUTO_UPDATE_RECORD,
      ...this.state.packs[pack.name],
      lastAttemptAt: nowIso,
    };
    this.state.packs[pack.name] = base;
    const g: Guard = {
      pack: pack.name,
      pgid: child.pid ?? 0,
      startedAt: nowIso,
      timeoutAt: new Date(nowMs + timeoutMs).toISOString(),
      stdoutFile,
      statusFile: this.resolveStatusFileFor(pack.workspaceRoot, pack.name, base.log, packCount),
    };
    if (!child.pid) return this.settleGuard(g, 1, null, false, 'failed to spawn hook');
    g.processStartedAt = processStartedAt(child.pid);
    this.state.active = g;
    this.persist(pack.name, config);
    this.guard = new ProcessGroupGuard(
      child.pid,
      ({ code, signal, timedOut }) => this.settleGuard(g, code, signal, timedOut),
      this.opts.timing,
    );
    this.guard.follow(child, timeoutMs);
  }

  private packStatus(
    pack: string,
    ws: string | null,
    config: proto.PackAutoUpdateConfig,
    packCount: number,
  ) {
    const saved = this.state.packs[pack];
    const running = this.state.active?.pack === pack;
    const sib =
      ws && !running ? parseTail(this.resolveStatusFileFor(ws, pack, saved?.log, packCount)) : null;
    return proto.buildPackAutoUpdateStatus(
      pack,
      saved,
      sib,
      running,
      config.enabled,
      config.interval_hours,
      this.nextScheduledAt,
    );
  }

  getStatus(params: proto.PackAutoUpdateStatusParams = {}): proto.PackAutoUpdateStatusResult {
    const config = this.loadConfig();
    const ws = this.resolveWorkspace();
    const discovered = this.discoverPacks();
    const names = new Set([
      ...discovered.map((p) => p.name),
      ...Object.keys(this.state.packs),
      ...(this.state.active ? [this.state.active.pack] : []),
    ]);
    return {
      config,
      updating: this.state.active !== null,
      activePack: this.state.active?.pack ?? null,
      packs: [...names]
        .filter((n) => !params.pack || n === params.pack)
        .sort()
        .map((n) => this.packStatus(n, ws, config, discovered.length)),
    };
  }

  getDoctorChecks(): proto.GatewayDoctorCheck[] {
    const nowMs = this.nowMs();
    return this.getStatus().packs.map((p) => ({
      id: `pack-auto-update-${p.pack}`,
      label: `Pack auto-update (${p.pack})`,
      ...proto.evaluatePackAutoUpdateDoctorStatus(p, nowMs),
    }));
  }
}

let singleton = new PackAutoUpdateManager();
export function initPackAutoUpdate(broadcast: BroadcastFn, opts?: PackAutoUpdateOptions) {
  singleton.stop();
  singleton = new PackAutoUpdateManager(broadcast, opts);
  singleton.start();
  return singleton;
}
export const stopPackAutoUpdate = () => singleton.stop();
export const isPackAutoUpdateMaintenanceActive = () => singleton.isMaintenanceActive();
export const assertPackAutoUpdateAdmissionOpen = () => singleton.assertAdmissionOpen();
export const packsAutoUpdateStatus = (p?: proto.PackAutoUpdateStatusParams) =>
  singleton.getStatus(p);
export const packAutoUpdateDoctorChecks = () => singleton.getDoctorChecks();
