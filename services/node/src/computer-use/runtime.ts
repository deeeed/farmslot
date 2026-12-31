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
  type ComputerUseTool,
  type NodeComputerUseHealth,
  type NodeComputerUseProbeParams,
  type NodeComputerUseStartParams,
  type NodeComputerUseStopResult,
} from '@farmslot/protocol';

import { resolveApps, type ResolvedApps } from './apps.js';
import { type Broker, openBroker } from './broker.js';
import { issueCredential, type LeaseCredential } from './credential.js';
import {
  callDriver,
  driverPaths,
  type DriverReply,
  requireTelemetryOff,
  startDriver,
  watchDriver,
} from './driver.js';
import { describeHealth } from './health.js';
import { consoleLocked, focusChanges, runningPids } from './host.js';
import { adoptApp, drainAppWork, endApp, noteUnreported } from './launched-apps.js';
import { type LeaseRecord, openRuntimeDir, thisProcess, updateLease } from './lease-file.js';
import { renderCapabilityManifest } from './manifest.js';
import {
  type ComputerUseHome,
  ComputerUseRefusedError,
  type HostReadiness,
  inspectHost,
  permissionBlockers,
} from './readiness.js';
import {
  clearStaleLease,
  endAnyLease,
  endOwnLease,
  type StaleCleanup,
  takeMac,
} from './teardown.js';

/** How long the driver may live when it only reads its permissions. */
const PROBE_LEASE_MS = 30_000;

interface ActiveLease {
  record: LeaseRecord;
  session: string;
  profile: NodeComputerUseStartParams['profile'];
  apps: ResolvedApps;
  /** The focus-change count when the lease began; any later change ends the lease. */
  focusCount: string;
  evidence: ComputerUseEvidence;
  credential: LeaseCredential;
  /** App launches and quits under way: each may still change the lease's record. */
  appWork: Set<Promise<unknown>>;
  broker?: Broker;
  unwatch?: () => void;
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
    if (!this.host.trusted) this.permissions = null;
    return this.host;
  }

  /** Read readiness, starting the driver briefly to ask macOS for its own permissions. */
  probe(params: NodeComputerUseProbeParams): Promise<NodeComputerUseHealth> {
    return this.exclusive(async () => {
      const host = await this.inspect(params);
      if (!this.active && host.trusted)
        await this.readPermissions(await openRuntimeDir(), host.app);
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
    if (!this.noteCleanup(await takeMac(directory, record))) return;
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
      await this.endProcesses(directory, record);
    }
  }

  /** Whatever fails here is kept as the leftover, so that the next start or stop tries again. */
  private async endProcesses(directory: string, record: LeaseRecord): Promise<void> {
    try {
      this.leftover = await endOwnLease(directory, record);
    } catch (error) {
      this.leftover = `Teardown failed: ${(error as Error).message}`;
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

  /** Record what was cleaned up. Whether this service may use the Mac now. */
  private noteCleanup({ held, leftover, ended }: StaleCleanup): boolean {
    if (!held) this.leftover = leftover;
    if (ended && ended.runId !== 'probe')
      this.noteStop(ended.leaseId, 'node-crashed', leftover === null);
    return !held && leftover === null;
  }

  /** At service start: a crashed service's driver outlives it, because macOS launched it. */
  sweep(): Promise<void> {
    return this.exclusive(async () => {
      this.noteCleanup(await clearStaleLease(await openRuntimeDir()));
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
      await this.open(params, params.policy, host, slotRepo, apps, await openRuntimeDir());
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
    if (!this.noteCleanup(await takeMac(directory, record)))
      throw new ComputerUseRefusedError(
        'COMPUTER_USE_BUSY',
        this.leftover ?? 'Another node service on this Mac holds the screen.',
      );
    let lease: ActiveLease | undefined;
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
      const opening: ActiveLease = {
        record,
        session,
        profile,
        apps,
        focusCount,
        credential: await issueCredential(slotRepo),
        appWork: new Set(),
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
      lease = opening;
      opening.broker = await openBroker(
        path.join(directory, COMPUTER_USE_BROKER_SOCKET),
        (request) => this.answer(opening, request),
      );
      opening.unwatch = watchDriver(paths.socket, () => this.endLater(opening, 'driver-exited'));
      opening.expiry = setTimeout(() => this.endLater(opening, 'expired'), durationMs);
      this.touch(opening);
      this.active = opening;
    } catch (error) {
      await this.shut(lease);
      await this.endProcesses(directory, record);
      throw error;
    }
  }

  /** Stop listening for recipes and for the driver. A failure here never keeps the driver alive. */
  private async shut(lease: ActiveLease | undefined): Promise<void> {
    clearTimeout(lease?.expiry);
    clearTimeout(lease?.idle);
    lease?.unwatch?.();
    const closed = await Promise.allSettled([lease?.broker?.close(), lease?.credential.remove()]);
    for (const result of closed)
      if (result.status === 'rejected')
        console.warn(`[computer-use] lease cleanup: ${(result.reason as Error).message}`);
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
      let clean = false;
      try {
        await this.shut(lease);
        const directory = await openRuntimeDir();
        await drainAppWork(lease.appWork, directory, lease.record);
        await this.endProcesses(directory, lease.record);
        clean = this.leftover === null;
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
      const ended = await endAnyLease(await openRuntimeDir());
      if (!ended) return { stopped: false };
      this.leftover = ended.leftover;
      this.noteStop(ended.record?.leaseId ?? 'none', reason, ended.leftover === null);
      this.report();
      if (ended.leftover) throw new Error(ended.leftover);
      return { stopped: true };
    });
  }

  private async answer(
    lease: ActiveLease,
    request: ComputerUseBrokerRequest,
  ): Promise<ComputerUseBrokerReply> {
    if (!lease.credential.matches(request.credential))
      return {
        ok: false,
        code: 'COMPUTER_USE_NOT_LEASED',
        message: 'This recipe belongs to another lease. Ask for the computer-use capability first.',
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
    // The lease may have ended while the screen was read.
    if (lease.ending) return this.endedReply(lease);
    if (tool === 'kill_app') return this.appWork(lease, () => endApp(lease, Number(args.pid)));
    let reply: DriverReply;
    try {
      reply = await (tool === 'launch_app'
        ? this.appWork(lease, () => this.launch(lease, args))
        : this.callTool(lease, tool, args));
    } catch (error) {
      if (lease.ending) return this.endedReply(lease);
      await this.end(lease, 'driver-exited');
      return { ok: false, code: 'DRIVER_EXITED', message: (error as Error).message };
    }
    return (await this.screenRefusal(lease)) ?? reply;
  }

  private async launch(lease: ActiveLease, args: Record<string, unknown>): Promise<DriverReply> {
    const before = await runningPids();
    try {
      const opened = await this.callTool(lease, 'launch_app', args);
      return opened.ok ? await adoptApp(lease, args, opened, before) : opened;
    } catch (error) {
      await noteUnreported(lease, String(args.bundle_id), before);
      throw error;
    }
  }

  private async callTool(
    lease: ActiveLease,
    tool: ComputerUseTool,
    args: Record<string, unknown>,
  ): Promise<DriverReply> {
    return callDriver(driverPaths(await openRuntimeDir()).socket, tool, {
      ...args,
      ...(COMPUTER_USE_INPUT_TOOLS.has(tool) && tool !== 'set_value'
        ? { delivery_mode: 'background' }
        : {}),
      session: lease.session,
    });
  }

  /** Work that changes which apps the lease owns; a teardown waits for it. */
  private appWork(lease: ActiveLease, work: () => Promise<DriverReply>): Promise<DriverReply> {
    const running = work().finally(() => lease.appWork.delete(running));
    lease.appWork.add(running);
    return running;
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
}
