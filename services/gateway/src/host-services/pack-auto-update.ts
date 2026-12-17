// pack-auto-update.ts - Gateway idle scheduler and persistent maintenance guard
// for packs declaring `hooks.auto_update` in pack.json.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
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

type BroadcastFn = (event: string, payload: unknown) => void;
const TIMING = { firstMs: 600_000, checkMs: 3_600_000, watchMs: 2_000, killGraceMs: 1_500 };
const reqCjs = createRequire(import.meta.url);
const { stripSecrets } = reqCjs(
  path.join(
    path.dirname(reqCjs.resolve('@farmslot/agent-runtime/scripts/native-worker-env.cjs')),
    'secret-env.cjs',
  ),
) as { stripSecrets: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv };
const EXTRA_SECRETS =
  'FARMSLOT_TOKEN,FARMSLOT_NODE_SECRET,FARMSLOT_ADMIN_TOKEN,FARMSLOT_API_TOKEN'.split(',');
type Guard = {
  pack: string;
  pgid: number;
  startedAt: string;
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
  timing?: { watchMs?: number; killGraceMs?: number };
  now?: () => number;
  getRuns?: () => readonly Pick<proto.Run, 'id' | 'status'>[];
  getSlots?: () => readonly Parameters<typeof proto.slotBlocksPackAutoUpdate>[0][];
  hasActivePrepares?: () => boolean;
  hasHeldLeases?: () => Promise<boolean>;
  isDraining?: () => boolean;
  onGuardCleared?: () => void;
}

const parseTail = (f: string | null) =>
  f && fs.existsSync(f)
    ? proto.parsePackAutoUpdateLine(fs.readFileSync(f, 'utf-8').slice(-65_536))
    : null;

function signalGroup(pgid: number, sig: NodeJS.Signals | 0): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, sig);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (sig === 0) return code === 'EPERM';
    if (code !== 'ESRCH') console.warn(`[pack-auto-update] ${sig} -${pgid}: ${String(err)}`);
    return false;
  }
}

function writeAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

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
  private activeTimeout: ReturnType<typeof setTimeout> | null = null;
  private activeSettled = false;
  private terminatingPgid: number | null = null;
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
    const root = slotConfig.resolveWorkspaceRoot(this.env(), slotConfig.farmslotRoot());
    const home = fh.farmslotHome(this.env());
    return root ?? (fs.existsSync(path.join(home, slotConfig.WORKSPACE_STATE_FILE)) ? home : null);
  }

  private discoverPacks() {
    const ws = this.resolveWorkspace();
    if (!ws) return [];
    let packs: Record<string, { source: string }> | undefined;
    try {
      packs = slotConfig.readWorkspaceState<{
        schema_version: number;
        packs?: Record<string, { source: string }>;
      }>(ws)?.packs;
    } catch (err) {
      console.warn(`[pack-auto-update] unreadable workspace state: ${(err as Error).message}`);
      return [];
    }
    return Object.entries(packs ?? {}).flatMap(([name, e]) => {
      if (typeof e?.source !== 'string') return [];
      const packDir = fh.resolvePackCheckoutDir(ws, e.source);
      const cmd = fh.readPackAutoUpdateJson<{ hooks?: { auto_update?: unknown } }>(
        path.join(packDir, 'pack.json'),
        (m) => console.warn(`[pack-auto-update] invalid pack.json (${name}): ${m}`),
      )?.hooks?.auto_update;
      return typeof cmd === 'string' && cmd.trim()
        ? [{ name, packDir, command: cmd.trim(), workspaceRoot: ws }]
        : [];
    });
  }

  private track<T extends TimerHandle>(t: T): T {
    return (t.unref(), this.timers.add(t), t);
  }
  private untrack(t: TimerHandle | null): void {
    if (t) (clearTimeout(t), this.timers.delete(t));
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
    this.activeTimeout = null;
    this.terminatingPgid = null;
    this.nextScheduledAt = null;
  }

  private terminateAndAwaitExit(guard: Guard, missingReason?: string): void {
    if (this.terminatingPgid === guard.pgid) return;
    this.terminatingPgid = guard.pgid;
    signalGroup(guard.pgid, 'SIGTERM');
    const killTimer = this.track(
      setTimeout(
        () => signalGroup(guard.pgid, 0) && signalGroup(guard.pgid, 'SIGKILL'),
        this.opts.timing?.killGraceMs ?? TIMING.killGraceMs,
      ),
    );
    this.awaitGroupExit(guard, null, 'SIGTERM', true, missingReason, killTimer);
  }

  private awaitGroupExit(
    guard: Guard,
    code: number | null,
    sig: NodeJS.Signals | null,
    timedOut: boolean,
    missingReason?: string,
    killTimer: ReturnType<typeof setTimeout> | null = null,
  ): void {
    let poll: ReturnType<typeof setInterval> | null = null;
    const finishIfGone = () => {
      if (this.state.active?.pgid !== guard.pgid)
        return (this.untrack(poll), this.untrack(killTimer));
      if (signalGroup(guard.pgid, 0)) return;
      (this.untrack(poll), this.untrack(killTimer), this.untrack(this.activeTimeout));
      this.activeTimeout = null;
      this.terminatingPgid = null;
      this.activeSettled = true;
      this.settleGuard(guard, code, sig, timedOut, missingReason);
    };
    finishIfGone();
    if (this.state.active?.pgid === guard.pgid)
      poll = this.track(
        setInterval(finishIfGone, Math.min(this.opts.timing?.watchMs ?? TIMING.watchMs, 40)),
      );
  }

  private rehydrateActiveGuard(): void {
    const active = this.state.active;
    if (!active) return;
    const deadlineMs = Date.parse(active.timeoutAt);
    let poll: ReturnType<typeof setInterval> | null = null;
    const tick = () => {
      const cur = this.state.active;
      if (!cur || cur.pgid !== active.pgid) return this.untrack(poll);
      if (Number.isFinite(deadlineMs) && this.nowMs() >= deadlineMs)
        return (
          this.untrack(poll),
          this.terminateAndAwaitExit(cur, 'timeout after gateway restart')
        );
      if (signalGroup(cur.pgid, 0)) return;
      this.untrack(poll);
      this.settleGuard(cur, null, null, false, 'exited without status after gateway restart');
    };
    tick();
    if (this.state.active?.pgid === active.pgid && this.terminatingPgid !== active.pgid)
      poll = this.track(setInterval(tick, this.opts.timing?.watchMs ?? TIMING.watchMs));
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
    this.persist(g.pack);
    this.opts.onGuardCleared?.();
  }

  private syncIdleBlocked(): boolean {
    const runs = (this.opts.getRuns ?? getAllRuns)();
    const slots = (this.opts.getSlots ?? (() => getCachedFleet()?.slots ?? []))();
    if (
      isGatewayShuttingDown() ||
      (this.opts.isDraining ?? isGatewayDraining)() ||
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
    const childEnv = stripSecrets({ ...this.env(), FARMSLOT_WORKSPACE: pack.workspaceRoot });
    for (const k of EXTRA_SECRETS) delete childEnv[k];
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
    this.state.active = g;
    this.activeSettled = false;
    this.terminatingPgid = null;
    this.persist(pack.name, config);
    child.unref();
    this.activeTimeout = this.track(
      setTimeout(() => !this.activeSettled && this.terminateAndAwaitExit(g), timeoutMs),
    );
    const onDone = (code: number | null, sig: NodeJS.Signals | null) => {
      if (!this.activeSettled && this.terminatingPgid !== g.pgid)
        this.awaitGroupExit(g, code, sig, false);
    };
    child.once('exit', onDone);
    child.once('error', () => onDone(1, null));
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
