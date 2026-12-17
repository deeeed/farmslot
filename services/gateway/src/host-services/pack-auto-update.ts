// pack-auto-update.ts - Gateway idle scheduler and persistent maintenance guard
// for packs declaring `hooks.auto_update` in pack.json.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';

import * as proto from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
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
const STRIPPED_SECRETS =
  'FARMSLOT_TOKEN,FARMSLOT_GATEWAY_TOKEN,FARMSLOT_NODE_SECRET,FARMSLOT_ADMIN_TOKEN,FARMSLOT_API_TOKEN'.split(
    ',',
  );
type Guard = {
  pack: string;
  pgid: number;
  startedAt: string;
  timeoutAt: string;
  stdoutFile: string;
  statusFile: string;
};
type State = {
  version: 1;
  active: Guard | null;
  packs: Record<string, proto.PersistedPackAutoUpdateRecord>;
};
type IdleSlotInfo = Pick<
  proto.SlotStatus,
  'slot' | 'manualReservation' | 'handoffRunId' | 'phase' | 'lifecycle' | 'currentRunId'
>;
export interface PackAutoUpdateOptions {
  enableScheduler?: boolean;
  workspaceRoot?: string;
  stateFile?: string;
  configFile?: string;
  env?: NodeJS.ProcessEnv;
  timing?: { watchMs?: number; killGraceMs?: number };
  now?: () => number;
  getRuns?: () => readonly Pick<proto.Run, 'id' | 'status'>[];
  getSlots?: () => readonly IdleSlotInfo[];
  hasActivePrepares?: () => boolean;
  hasHeldLeases?: () => Promise<boolean>;
  isDraining?: () => boolean;
  onGuardCleared?: () => void;
}

const packDirFor = (ws: string, src: string) =>
  /^(https?|ssh|git):\/\//.test(src) || /^[\w.-]+@[\w.-]+:/.test(src)
    ? path.join(ws, 'packs', path.basename(src).replace(/\.git$/, ''))
    : path.resolve(src);
const siblingStatus = (ws: string, log?: string | null) =>
  log?.endsWith('.log')
    ? log.replace(/\.log$/, '.json')
    : path.join(ws, 'logs', 'auto-update.json');
const readTail = (f: string) =>
  fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').slice(-65_536) : null;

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

function readJson<T>(filePath: string): T | null {
  const raw = readTail(filePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`[pack-auto-update] invalid ${filePath}: ${(err as Error).message}`);
    return null;
  }
}

function writeAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function defaultHasHeldLeases(slots: readonly Pick<proto.SlotStatus, 'slot'>[]) {
  const held = (s: string) => s !== 'released' && s !== 'error';
  try {
    const reg = getRuntimeCapabilityRegistry();
    for (const s of slots)
      if ((await reg.status({ slotId: s.slot })).leases.some((l) => held(l.state))) return true;
    return false;
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes('not registered')) throw err;
    const cap = currentFarmPaths('gateway').state.capabilityStore;
    return (await new RuntimeCapabilityStore(cap).load()).leases.some((l) => held(l.state));
  }
}

export class PackAutoUpdateManager {
  private state: State = { version: 1, active: null, packs: {} };
  private launching = false;
  private timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
  private activeTimeout: ReturnType<typeof setTimeout> | null = null;
  private activeSettled = false;
  private nextScheduledAt: string | null = null;

  constructor(
    private readonly broadcast: BroadcastFn = () => {},
    private readonly opts: PackAutoUpdateOptions = {},
  ) {}

  private nowMs = () => this.opts.now?.() ?? Date.now();
  private env = () => this.opts.env ?? process.env;
  private paths = () => {
    const fp = currentFarmPaths('gateway', this.env());
    return {
      state:
        this.opts.stateFile ??
        path.join(path.dirname(fp.state.dispatchQueue), 'pack-auto-update.json'),
      config: this.opts.configFile ?? path.join(fp.config, 'auto-update.json'),
    };
  };
  loadConfig = () => proto.parsePackAutoUpdateConfig(readJson(this.paths().config));
  isMaintenanceActive = () => this.launching || this.state.active !== null;

  assertAdmissionOpen(): void {
    if (!this.isMaintenanceActive()) return;
    const p = this.state.active?.pack;
    throw new GatewayMethodError('FARM_UPDATING', `Updating farm${p ? ` (${p})` : ''}; retry soon`);
  }

  private resolveWorkspace(): string | null {
    if (this.opts.workspaceRoot) return path.resolve(this.opts.workspaceRoot);
    const root = slotConfig.resolveWorkspaceRoot(this.env(), slotConfig.farmslotRoot());
    const home = farmslotHome(this.env());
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
      const packDir = packDirFor(ws, e.source);
      const cmd = readJson<{ hooks?: { auto_update?: unknown } }>(path.join(packDir, 'pack.json'))
        ?.hooks?.auto_update;
      return typeof cmd === 'string' && cmd.trim()
        ? [{ name, packDir, command: cmd.trim(), workspaceRoot: ws }]
        : [];
    });
  }

  start(): void {
    this.stop();
    const p = readJson<Partial<State>>(this.paths().state);
    this.state = {
      version: 1,
      active: p?.active ?? null,
      packs: p?.packs && typeof p.packs === 'object' ? { ...p.packs } : {},
    };
    this.rehydrateActiveGuard();
    if (this.opts.enableScheduler === false) return;
    const arm = (ms: number, repeat: boolean) => {
      this.nextScheduledAt = new Date(this.nowMs() + ms).toISOString();
      const t = (repeat ? setInterval : setTimeout)(() => {
        this.nextScheduledAt = new Date(this.nowMs() + TIMING.checkMs).toISOString();
        void this.checkNow();
        if (!repeat) arm(TIMING.checkMs, true);
      }, ms);
      t.unref();
      this.timers.add(t);
    };
    arm(TIMING.firstMs, false);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.activeTimeout) (clearTimeout(this.activeTimeout), (this.activeTimeout = null));
    this.nextScheduledAt = null;
  }

  private killPg(pgid: number): void {
    signalGroup(pgid, 'SIGTERM');
    const grace = this.opts.timing?.killGraceMs ?? TIMING.killGraceMs;
    setTimeout(() => signalGroup(pgid, 0) && signalGroup(pgid, 'SIGKILL'), grace).unref();
  }

  private rehydrateActiveGuard(): void {
    const active = this.state.active;
    if (!active) return;
    const deadlineMs = Date.parse(active.timeoutAt);
    let poll: ReturnType<typeof setInterval> | null = null;
    const tick = () => {
      const cur = this.state.active;
      const done = !cur || cur.pgid !== active.pgid;
      const timedOut = !done && Number.isFinite(deadlineMs) && this.nowMs() >= deadlineMs;
      if (!done && signalGroup(cur.pgid, 0) && !timedOut) return;
      if (poll) (clearInterval(poll), this.timers.delete(poll), (poll = null));
      if (done) return;
      if (timedOut) this.killPg(cur.pgid);
      this.settleGuard(cur, null, null, timedOut, 'exited without status after gateway restart');
    };
    tick();
    if (!this.state.active) return;
    poll = setInterval(tick, this.opts.timing?.watchMs ?? TIMING.watchMs);
    poll.unref();
    this.timers.add(poll);
  }

  private readOutput(g: Guard): proto.ParsedPackAutoUpdateOutput | null {
    const out = readTail(g.stdoutFile);
    const parsedOut = out && proto.parsePackAutoUpdateLine(out);
    if (parsedOut) return parsedOut;
    const sib = readTail(g.statusFile);
    const parsedSib = sib && proto.parsePackAutoUpdateLine(sib);
    return parsedSib && (!parsedSib.lastCheck || parsedSib.lastCheck >= g.startedAt)
      ? parsedSib
      : null;
  }

  private persist(pack: string, config = this.loadConfig()): void {
    writeAtomic(this.paths().state, this.state);
    this.broadcast(proto.Events.PACKS_AUTO_UPDATE_UPDATED, {
      updating: this.state.active !== null,
      activePack: this.state.active?.pack ?? null,
      pack: this.packStatus(pack, this.resolveWorkspace(), config),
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

  private syncIdleBlocked(
    runs: readonly Pick<proto.Run, 'id' | 'status'>[],
    slots: readonly IdleSlotInfo[],
  ): boolean {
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
    const packs = this.discoverPacks().filter((p) => !options.pack || p.name === options.pack);
    if (packs.length === 0) return false;
    this.launching = true;
    try {
      const runs = (this.opts.getRuns ?? getAllRuns)();
      const slots = (this.opts.getSlots ?? (() => getCachedFleet()?.slots ?? []))();
      if (this.syncIdleBlocked(runs, slots)) return false;
      if (await (this.opts.hasHeldLeases?.() ?? defaultHasHeldLeases(slots))) return false;
      const nowMs = this.nowMs();
      const intervalMs = config.interval_hours * 3_600_000;
      const due = packs.find((p) => {
        if (options.force) return true;
        const last = this.state.packs[p.name]?.lastAttemptAt;
        return (
          !last || !Number.isFinite(Date.parse(last)) || nowMs - Date.parse(last) >= intervalMs
        );
      });
      if (!due || this.syncIdleBlocked((this.opts.getRuns ?? getAllRuns)(), slots)) return false;
      this.spawnPackHook(due, config, Boolean(options.force));
      return true;
    } finally {
      this.launching = false;
    }
  }

  private spawnPackHook(
    pack: { name: string; packDir: string; command: string; workspaceRoot: string },
    config: proto.PackAutoUpdateConfig,
    force: boolean,
  ) {
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const timeoutMs = config.timeout_minutes * 60_000;
    const stdoutFile = path.join(
      path.dirname(this.paths().state),
      `pack-auto-update-${pack.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.stdout`,
    );
    fs.mkdirSync(path.dirname(stdoutFile), { recursive: true });
    const fd = fs.openSync(stdoutFile, 'w', 0o600);
    const childEnv: NodeJS.ProcessEnv = { ...this.env(), FARMSLOT_WORKSPACE: pack.workspaceRoot };
    for (const k of STRIPPED_SECRETS) delete childEnv[k];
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
      statusFile: siblingStatus(pack.workspaceRoot, base.log),
    };
    if (!child.pid) return this.settleGuard(g, 1, null, false, 'failed to spawn hook');
    this.state.active = g;
    this.activeSettled = false;
    this.persist(pack.name, config);
    child.unref();

    const finish = (code: number | null, sig: NodeJS.Signals | null, timedOut: boolean) => {
      if (this.activeSettled) return;
      this.activeSettled = true;
      if (this.activeTimeout) (clearTimeout(this.activeTimeout), (this.activeTimeout = null));
      this.settleGuard(g, code, sig, timedOut);
    };
    this.activeTimeout = setTimeout(
      () => !this.activeSettled && (this.killPg(g.pgid), finish(null, 'SIGTERM', true)),
      timeoutMs,
    );
    this.activeTimeout.unref();
    child.once('exit', (code, sig) => finish(code, sig, false));
    child.once('error', () => finish(1, null, false));
  }

  private packStatus(pack: string, ws: string | null, config: proto.PackAutoUpdateConfig) {
    const saved = this.state.packs[pack];
    const running = this.state.active?.pack === pack;
    const sib = ws && !running ? readTail(siblingStatus(ws, saved?.log)) : null;
    return proto.buildPackAutoUpdateStatus(
      pack,
      saved,
      sib ? proto.parsePackAutoUpdateLine(sib) : null,
      running,
      config.enabled,
      config.interval_hours,
      this.nextScheduledAt,
    );
  }

  getStatus(params: proto.PackAutoUpdateStatusParams = {}): proto.PackAutoUpdateStatusResult {
    const config = this.loadConfig();
    const ws = this.resolveWorkspace();
    const names = new Set([
      ...this.discoverPacks().map((p) => p.name),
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
        .map((n) => this.packStatus(n, ws, config)),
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
