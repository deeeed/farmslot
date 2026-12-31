// runtime.ts: one computer-use lease on this Mac, from driver start to confirmed teardown.
import { createHash, randomUUID } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  COMPUTER_USE_BROKER_SOCKET,
  COMPUTER_USE_INPUT_TOOLS,
  COMPUTER_USE_LEASE_LIMIT_MS,
  type ComputerUseBrokerReply,
  type ComputerUseBrokerRequest,
  computerUseCallRefusal,
  type ComputerUseDriverPin,
  type ComputerUseEvidence,
  type ComputerUseEvidenceAction,
  type ComputerUsePolicy,
  type ComputerUseStopReason,
  type NodeComputerUseHealth,
  type NodeComputerUseProbeParams,
  type NodeComputerUseStartParams,
  type NodeComputerUseStopResult,
} from '@farmslot/protocol';

import { isInside, resolveApps, type ResolvedApps } from './apps.js';
import { type Broker, openBroker } from './broker.js';
import {
  callDriver,
  driverPaths,
  type DriverReply,
  requireTelemetryOff,
  runningDrivers,
  startDriver,
} from './driver.js';
import { describeHealth } from './health.js';
import { consoleLocked, endProcess, focusChanges, processIdentity, runningPids } from './host.js';
import {
  claimLease,
  type LeaseRecord,
  openRuntimeDir,
  ownerAlive,
  readLease,
  thisProcess,
  updateLease,
} from './lease-file.js';
import { renderCapabilityManifest } from './manifest.js';
import {
  type ComputerUseHome,
  ComputerUseRefusedError,
  type HostReadiness,
  inspectHost,
  permissionBlockers,
} from './readiness.js';
import { APP_EXIT_GRACE_MS, endLease } from './teardown.js';

/** How long the driver may live when it only reads its permissions. */
const PROBE_LEASE_MS = 30_000;

interface ActiveLease {
  record: LeaseRecord;
  session: string;
  slotRepo: string;
  profile: NodeComputerUseStartParams['profile'];
  apps: ResolvedApps;
  /** The focus-change count when the lease began; any later change ends the lease. */
  focusCount: string;
  evidence: ComputerUseEvidence;
  broker?: Broker;
  expiry?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
  ending?: Promise<boolean>;
}

type Permissions = { accessibility: boolean; screenRecording: boolean };

export class ComputerUseRuntime {
  private active: ActiveLease | null = null;
  /** Start, probe and stop run one at a time; recipe calls do not wait for them. */
  private queue: Promise<unknown> = Promise.resolve();
  private pin: ComputerUseDriverPin | null = null;
  private policy: ComputerUsePolicy = 'off';
  private host: HostReadiness | null = null;
  private permissions: Permissions | null = null;
  private lastStop: NodeComputerUseHealth['lastStop'];
  private leftover: string | null = null;

  constructor(
    private readonly home: ComputerUseHome,
    private readonly changed: (health: NodeComputerUseHealth) => void,
  ) {}

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    // Waits for the last one to settle; its own caller gets its failure.
    const result = Promise.allSettled([previous]).then(work);
    this.queue = result;
    return result;
  }

  health(): NodeComputerUseHealth {
    const { policy, pin, host, permissions, lastStop, leftover } = this;
    const lease = this.active?.record;
    return describeHealth({ policy, pin, host, permissions, lease, lastStop, leftover });
  }

  private async inspect(params: NodeComputerUseProbeParams): Promise<HostReadiness> {
    this.pin = params.pin;
    this.policy = params.policy;
    this.host = await inspectHost(this.home, params.pin);
    if (!this.host.sha256 || this.host.sha256 !== params.pin.executableSha256)
      this.permissions = null;
    return this.host;
  }

  /** Read readiness, starting the driver briefly to ask macOS for its own permissions. */
  probe(params: NodeComputerUseProbeParams): Promise<NodeComputerUseHealth> {
    return this.exclusive(async () => {
      const host = await this.inspect(params);
      if (!this.active && host.sha256 === params.pin.executableSha256) {
        const directory = await openRuntimeDir();
        if (await this.clearStale(directory)) await this.readPermissions(directory, host.app);
      }
      return this.report();
    });
  }

  /** Push the state to the gateway, which learns every change this way, and return it. */
  private report(): NodeComputerUseHealth {
    const health = this.health();
    this.changed(health);
    return health;
  }

  private async readPermissions(directory: string, app: string): Promise<void> {
    const paths = driverPaths(directory);
    const record = await this.newRecord({ runId: 'probe', slotId: 'probe' }, PROBE_LEASE_MS);
    await claimLease(directory, record);
    try {
      await requireTelemetryOff(app);
      await writeFile(
        paths.manifest,
        renderCapabilityManifest({
          // The driver needs one app to accept a manifest; no session is opened to use it.
          bundleIds: ['com.apple.calculator'],
          executables: [],
          tools: [],
          expiresAfterMs: PROBE_LEASE_MS,
          idleTimeoutMs: PROBE_LEASE_MS,
        }),
        { mode: 0o600 },
      );
      record.driver = await startDriver(app, directory, paths);
      await updateLease(directory, record);
      this.permissions = await this.askPermissions(paths.socket);
    } finally {
      await this.endRecorded(directory, record);
    }
  }

  private async askPermissions(socket: string): Promise<Permissions> {
    const reply = await callDriver(socket, 'check_permissions', { prompt: false });
    if (!reply.ok) throw new Error(`check_permissions: ${reply.message}`);
    return {
      accessibility: reply.result.accessibility === true,
      screenRecording: reply.result.screen_recording === true,
    };
  }

  private async newRecord(
    owner: { runId: string; slotId: string },
    durationMs: number,
  ): Promise<LeaseRecord> {
    return {
      leaseId: randomUUID(),
      ...owner,
      expiresAt: new Date(Date.now() + durationMs).toISOString(),
      owner: await thisProcess(),
      apps: [],
    };
  }

  /** Whether nothing survived. */
  private async endRecorded(
    directory: string,
    record: Pick<LeaseRecord, 'apps'>,
  ): Promise<boolean> {
    this.leftover = await endLease(directory, record);
    return this.leftover === null;
  }

  /** End a lease whose node service is gone. False while another live service holds the Mac. */
  private async clearStale(directory: string): Promise<boolean> {
    const record = await readLease(directory);
    // The lease file is written before a driver starts, so a driver without one is an orphan.
    if (!record) return this.endRecorded(directory, { apps: [] });
    if (record.owner.pid !== process.pid && (await ownerAlive(record))) return false;
    const clean = await this.endRecorded(directory, record);
    if (record.runId !== 'probe') this.noteStop(record.leaseId, 'node-crashed', clean);
    return clean;
  }

  /** At service start: a crashed service's driver outlives it, because macOS launched it. */
  sweep(): Promise<void> {
    return this.exclusive(async () => {
      await this.clearStale(await openRuntimeDir());
    });
  }

  private noteStop(leaseId: string, reason: ComputerUseStopReason, clean: boolean): void {
    this.lastStop = { leaseId, reason, clean, at: new Date().toISOString() };
    console.log(`[computer-use] lease ${leaseId} ended: ${reason}, clean=${clean}`);
  }

  start(params: NodeComputerUseStartParams): Promise<NodeComputerUseHealth> {
    return this.exclusive(async () => {
      if (params.policy === 'off')
        throw new ComputerUseRefusedError('COMPUTER_USE_OFF', 'Computer use is off on this Mac.');
      await this.active?.ending;
      const held = this.active?.record;
      if (held) {
        if (held.slotId === params.slotId && held.runId === params.runId) return this.health();
        throw new ComputerUseRefusedError(
          'COMPUTER_USE_BUSY',
          `Slot ${held.slotId} holds this Mac until ${held.expiresAt}.`,
        );
      }
      const host = await this.inspect(params);
      if (params.profile.preconditions.audioInput && host.audioInputs.length === 0)
        throw new ComputerUseRefusedError(
          'COMPUTER_USE_BLOCKED',
          'This profile needs an audio input device and the Mac has none.',
        );
      if (host.blockers.length)
        throw new ComputerUseRefusedError('COMPUTER_USE_BLOCKED', host.blockers.join(' '));
      const slotRepo = await realpath(params.slotRepo);
      const apps = await resolveApps(params.profile.allowedApps, slotRepo);
      const directory = await openRuntimeDir();
      if (!(await this.clearStale(directory)))
        throw new ComputerUseRefusedError(
          'COMPUTER_USE_BUSY',
          this.leftover ?? 'Another node service on this Mac holds the screen.',
        );
      await this.open(params, params.policy, host, slotRepo, apps, directory);
      return this.report();
    });
  }

  private async open(
    params: NodeComputerUseStartParams,
    policy: Exclude<ComputerUsePolicy, 'off'>,
    host: HostReadiness,
    slotRepo: string,
    apps: ResolvedApps,
    directory: string,
  ): Promise<void> {
    const { profile, pin } = params;
    const paths = driverPaths(directory);
    const durationMs = Math.min(profile.expiresAfterMs, COMPUTER_USE_LEASE_LIMIT_MS[policy]);
    const manifest = renderCapabilityManifest({
      ...apps,
      tools: profile.allowedTools,
      expiresAfterMs: durationMs,
      idleTimeoutMs: profile.idleTimeoutMs,
    });
    const record = await this.newRecord(params, durationMs);
    await claimLease(directory, record);
    try {
      await requireTelemetryOff(host.app);
      await writeFile(paths.manifest, manifest, { mode: 0o600 });
      const focusCount = await focusChanges();
      record.driver = await startDriver(host.app, directory, paths);
      await updateLease(directory, record);
      this.permissions = await this.askPermissions(paths.socket);
      const missing = permissionBlockers(this.permissions);
      if (missing.length)
        throw new ComputerUseRefusedError('COMPUTER_USE_BLOCKED', missing.join(' '));
      const session = `farmslot-${record.leaseId}`;
      const opened = await callDriver(paths.socket, 'start_session', { session });
      if (!opened.ok) throw new Error(`start_session: ${opened.message}`);
      const lease: ActiveLease = {
        record,
        session,
        slotRepo,
        profile,
        apps,
        focusCount,
        evidence: {
          version: 1,
          leaseId: record.leaseId,
          driver: { version: pin.version, sha256: pin.executableSha256 },
          manifestSha256: createHash('sha256').update(manifest).digest('hex'),
          actions: [],
          focusViolations: 0,
          teardown: 'active',
        },
      };
      lease.broker = await openBroker(path.join(directory, COMPUTER_USE_BROKER_SOCKET), (request) =>
        this.answer(lease, request),
      );
      lease.expiry = setTimeout(() => this.endLater(lease, 'expired'), durationMs);
      this.touch(lease);
      this.active = lease;
    } catch (error) {
      await this.endRecorded(directory, record);
      throw error;
    }
  }

  private touch(lease: ActiveLease): void {
    clearTimeout(lease.idle);
    if (lease.ending) return;
    lease.idle = setTimeout(() => this.endLater(lease, 'idle'), lease.profile.idleTimeoutMs);
  }

  private endLater(lease: ActiveLease, reason: ComputerUseStopReason): void {
    this.end(lease, reason).catch((error: Error) =>
      console.error(`[computer-use] teardown after ${reason} failed: ${error.message}`),
    );
  }

  /** Teardown, once per lease whoever asks first. Resolves to whether nothing survived. */
  private end(lease: ActiveLease, reason: ComputerUseStopReason): Promise<boolean> {
    lease.ending ??= (async () => {
      clearTimeout(lease.expiry);
      clearTimeout(lease.idle);
      let clean = false;
      try {
        const directory = await openRuntimeDir();
        await lease.broker?.close();
        clean = await this.endRecorded(directory, lease.record);
      } finally {
        lease.evidence.teardown = { reason, clean };
        this.active = null;
        this.noteStop(lease.record.leaseId, reason, clean);
        this.report();
      }
      return clean;
    })();
    return lease.ending;
  }

  /**
   * End this service's lease, or only the named slot's. `revoked` is a person's emergency
   * stop: it also ends a driver with no lease, or one another node service here started.
   * A start in progress finishes first, so its driver cannot appear after this returns.
   */
  stop(
    reason: ComputerUseStopReason,
    slotId?: string,
  ): Promise<Omit<NodeComputerUseStopResult, 'health'>> {
    return this.exclusive(async () => {
      const lease = this.active;
      if (lease && (slotId === undefined || lease.record.slotId === slotId)) {
        if (!(await this.end(lease, reason)))
          throw new Error(this.leftover ?? 'computer-use teardown is not confirmed');
        return { stopped: true };
      }
      if (reason !== 'revoked' && !this.leftover) return { stopped: false };
      const directory = await openRuntimeDir();
      const record = await readLease(directory);
      const running = (await runningDrivers(driverPaths(directory))).length > 0;
      if (!record && !running) return { stopped: false };
      const clean = await this.endRecorded(directory, record ?? { apps: [] });
      this.noteStop(record?.leaseId ?? 'none', reason, clean);
      this.report();
      if (!clean) throw new Error(this.leftover ?? 'computer-use teardown is not confirmed');
      return { stopped: true };
    });
  }

  private async answer(
    lease: ActiveLease,
    request: ComputerUseBrokerRequest,
  ): Promise<ComputerUseBrokerReply> {
    const root = await realpath(request.projectRoot);
    if (root !== lease.slotRepo && !isInside(lease.slotRepo, root))
      return {
        ok: false,
        code: 'COMPUTER_USE_NOT_LEASED',
        message: 'Another slot holds this Mac. Ask for the computer-use capability first.',
      };
    if (request.op === 'status')
      return {
        ok: true,
        status: {
          leaseId: lease.record.leaseId,
          expiresAt: lease.record.expiresAt,
          allowedTools: lease.profile.allowedTools,
        },
      };
    this.touch(lease);
    const reply = await this.guardedCall(lease, request);
    const input = COMPUTER_USE_INPUT_TOOLS.has(request.tool);
    const action: ComputerUseEvidenceAction = {
      at: new Date().toISOString(),
      tool: request.tool,
      ...request.element,
      ...(input ? { deliveryMode: 'background' as const } : {}),
      ok: reply.ok,
      ...(reply.ok ? {} : { code: reply.code }),
    };
    // Reads repeat while a recipe waits; only what changed something is proof.
    if (input || !reply.ok || request.tool === 'launch_app' || request.tool === 'kill_app')
      lease.evidence.actions.push(action);
    return { ...reply, evidence: lease.evidence };
  }

  private async guardedCall(
    lease: ActiveLease,
    { tool, args }: Extract<ComputerUseBrokerRequest, { op: 'call' }>,
  ): Promise<DriverReply> {
    const refusal = computerUseCallRefusal(tool, args, lease.profile.allowedTools);
    if (refusal) return { ok: false, ...refusal };
    const before = await this.screenRefusal(lease);
    if (before) return before;
    if (tool === 'kill_app') return this.endApp(lease, Number(args.pid));
    const pids = tool === 'launch_app' ? await runningPids() : null;
    let reply: DriverReply;
    try {
      reply = await callDriver(driverPaths(await openRuntimeDir()).socket, tool, {
        ...args,
        ...(COMPUTER_USE_INPUT_TOOLS.has(tool) && tool !== 'set_value'
          ? { delivery_mode: 'background' }
          : {}),
        session: lease.session,
      });
    } catch (error) {
      if (lease.ending) return this.endedReply(lease);
      await this.end(lease, 'driver-exited');
      return { ok: false, code: 'DRIVER_EXITED', message: (error as Error).message };
    }
    if (pids && reply.ok) reply = await this.adoptApp(lease, args, reply, pids);
    return (await this.screenRefusal(lease)) ?? reply;
  }

  private async endedReply(lease: ActiveLease): Promise<DriverReply> {
    await lease.ending;
    const { teardown } = lease.evidence;
    const reason = teardown === 'active' ? 'ended' : teardown.reason;
    return { ok: false, code: 'COMPUTER_USE_ENDED', message: `The lease ended: ${reason}.` };
  }

  /** Stop the lease when the screen is locked or a different app came to the front. */
  private async screenRefusal(lease: ActiveLease): Promise<DriverReply | null> {
    if (lease.ending) return this.endedReply(lease);
    const [locked, focusCount] = await Promise.all([consoleLocked(), focusChanges()]);
    if (locked) {
      await this.end(lease, 'screen-locked');
      return { ok: false, code: 'SCREEN_LOCKED', message: 'The Mac is locked; nothing was sent.' };
    }
    if (focusCount === lease.focusCount) return null;
    lease.evidence.focusViolations += 1;
    await this.end(lease, 'focus-moved');
    return {
      ok: false,
      code: 'FOCUS_MOVED',
      message: 'Another app came to the front, so the lease was ended.',
    };
  }

  /** Remember an app this lease launched, and refuse a copy that is not this slot's build. */
  private async adoptApp(
    lease: ActiveLease,
    args: Record<string, unknown>,
    reply: Extract<DriverReply, { ok: true }>,
    before: ReadonlySet<number>,
  ): Promise<DriverReply> {
    const pid = Number(reply.result.pid);
    const app = Number.isSafeInteger(pid) && pid > 0 ? await processIdentity(pid) : null;
    if (!app)
      return { ok: false, code: 'APP_NOT_RUNNING', message: 'The app exited right after launch.' };
    if (!before.has(pid)) {
      lease.record.apps.push(app);
      await updateLease(await openRuntimeDir(), lease.record);
    }
    const build = lease.apps.builds.get(String(args.bundle_id));
    if (build === undefined || build === app.executable) return reply;
    if (!before.has(pid)) await this.endApp(lease, pid);
    return {
      ok: false,
      code: 'WRONG_APP_BUILD',
      message: `macOS opened ${app.executable}, not this slot's build ${build}.`,
    };
  }

  /** End an app this lease launched. One that was already open belongs to someone else. */
  private async endApp(lease: ActiveLease, pid: number): Promise<DriverReply> {
    const app = lease.record.apps.find((entry) => entry.pid === pid);
    if (!app)
      return {
        ok: false,
        code: 'APP_NOT_LAUNCHED_HERE',
        message: `This lease did not launch process ${pid}.`,
      };
    if (!(await endProcess(app, APP_EXIT_GRACE_MS)))
      return { ok: false, code: 'APP_STILL_RUNNING', message: `Process ${pid} did not exit.` };
    lease.record.apps = lease.record.apps.filter((entry) => entry !== app);
    await updateLease(await openRuntimeDir(), lease.record);
    return { ok: true, result: { pid, terminated: true } };
  }
}
