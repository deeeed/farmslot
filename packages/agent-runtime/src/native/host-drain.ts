import type {
  NativeConversationUpdate,
  NativeSessionInfo,
  NativeSessionReadResult,
} from '@farmslot/protocol';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

import {
  buildDrainRehydrateLaunch,
  defaultDrainLog,
  drainIdleKeepReason,
  type RefreshAndRehydrateClient,
  type RefreshAndRehydrateOptions,
  type RefreshAndRehydrateResult,
  refreshAndRehydrateStaleHost,
  standaloneResumeKeepReason,
} from './host-drain-rehydrate.js';
import { type HostIdentity, requestHost } from './ipc.js';
import { NATIVE_WORKER_READ } from './worker-launch.js';

export {
  buildDrainRehydrateLaunch,
  drainIdleKeepReason,
  type RefreshAndRehydrateClient,
  type RefreshAndRehydrateOptions,
  type RefreshAndRehydrateResult,
  refreshAndRehydrateStaleHost,
  standaloneResumeKeepReason,
};

export const DEFAULT_NATIVE_HOST_DRAIN_POLL_MS = 10_000;

export interface NativeHostDrainClient extends RefreshAndRehydrateClient {
  metadata(): { hostUpdatePending?: boolean };
  liveSessions(): Promise<NativeSessionInfo[]>;
  /** Whether the primary host itself (ignoring any isolated eval host) awaits a runtime refresh. */
  primaryHostUpdatePending?(): boolean;
  /** Isolated eval host client, drained independently so active chats never block eval upgrades. */
  evalHostDrainClient?(): NativeHostDrainClient | undefined;
}

export interface NativeHostDrainMonitorOptions {
  pollIntervalMs?: number;
  warmAfterRetire?: boolean;
  /** Which idle worker sessions keep the host; without it, every one does. */
  workerKeepPolicy?: RefreshAndRehydrateOptions['workerKeepPolicy'];
  onRehydrated?: RefreshAndRehydrateOptions['onRehydrated'];
  onLog?: (level: 'info' | 'warn', message: string) => void;
  /** Called when the monitor arms (a host went stale) or disarms (it refreshed, or needs none). */
  onArmedChange?: (armed: boolean) => void;
  /** Called when a sub-host refreshes while the monitor remains armed for another stale host. */
  onHostStateChange?: () => void;
}

/** Annotate a live session when its host is running an older runtime pending drain-on-idle. */
export function annotateSkewedSession(
  session: NativeSessionInfo,
  skewed: boolean,
): NativeSessionInfo {
  if (!skewed || session.processStopped) return session;
  return { ...session, hostUpdatePending: true };
}

/** Annotate conversation stream updates when subscribed to a skewed native host. */
export function annotateSkewedConversationUpdate(
  update: NativeConversationUpdate,
  skewed: boolean,
): NativeConversationUpdate {
  if (!skewed) return update;
  if (update.kind === 'reset') {
    return {
      ...update,
      snapshot: {
        ...update.snapshot,
        session: annotateSkewedSession(update.snapshot.session, true),
      },
    };
  }
  if (update.kind === 'replay') {
    return {
      ...update,
      page: {
        ...update.page,
        session: annotateSkewedSession(update.page.session, true),
      },
    };
  }
  if (update.kind === 'delta' && update.page.session) {
    return {
      ...update,
      page: {
        ...update.page,
        session: annotateSkewedSession(update.page.session, true),
      },
    };
  }
  return update;
}

function isSessionRecord(value: object): value is NativeSessionInfo {
  return 'id' in value && 'state' in value && 'runner' in value;
}

function isSessionReadPage(value: object): value is NativeSessionReadResult {
  return 'session' in value && 'events' in value && 'cursor' in value;
}

/** Annotate read/list/inspect host responses when served by a skewed native host. */
export function annotateSkewedReadOrList<T>(method: string, result: T, skewed: boolean): T {
  if (!skewed || !result || typeof result !== 'object') return result;
  if (method === 'list' && Array.isArray(result)) {
    return result.map((entry) =>
      entry && typeof entry === 'object' && isSessionRecord(entry)
        ? annotateSkewedSession(entry, true)
        : entry,
    ) as T;
  }
  if (method === 'inspect' && isSessionRecord(result)) {
    return annotateSkewedSession(result, true) as T;
  }
  if ((method === 'read' || method === NATIVE_WORKER_READ) && isSessionReadPage(result)) {
    return { ...result, session: annotateSkewedSession(result.session, true) } as T;
  }
  return result;
}

function errorCodeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * Collect every busy reason that blocks stopping live sessions on a stale host: non-idle state,
 * pending approval/compaction, policy-retained sessions, or queued/pending commands on the host.
 */
export async function findRefreshBusyReasons(
  host: HostIdentity,
  live: readonly NativeSessionInfo[],
  kept: ReadonlyMap<string, string>,
): Promise<string[]> {
  const busy = live.flatMap((session) => {
    const reason =
      session.state !== 'idle'
        ? session.state
        : session.approvalModePending
          ? 'approval mode change pending'
          : session.contextCompactions?.some((row) => row.status === 'pending')
            ? 'compacting'
            : kept.get(session.id);
    return reason ? [`${session.id} (${reason})`] : [];
  });
  if (busy.length || !live.length) return busy;
  return findQueuedOrPendingBusyReasons(host, live);
}

/**
 * Passively check every seemingly idle live session for queued commands, pending requests, or
 * a state transition since the list census. Protects older hosts whose `prepareUpgrade` fence
 * predates the host-side queued-command check, and fails closed on unreadable sessions.
 */
export async function findQueuedOrPendingBusyReasons(
  host: HostIdentity,
  live: readonly NativeSessionInfo[],
): Promise<string[]> {
  const busy: string[] = [];
  for (const session of live) {
    try {
      const page = await requestHost<NativeSessionReadResult>(host, {
        method: 'read',
        owner: session.ownerPrincipalId,
        id: session.id,
        after: 0,
        limit: 1,
      });
      if (page.session.state !== 'idle') {
        busy.push(`${session.id} (${page.session.state})`);
      } else if (page.pendingRequests.length > 0) {
        busy.push(`${session.id} (waiting on a request)`);
      } else if (
        page.commands.some(
          (command) =>
            isNativeReceiptActivelyQueued(command) ||
            (command.generation === page.session.generation && command.state === 'pending'),
        )
      ) {
        busy.push(`${session.id} (queued input pending)`);
      }
    } catch (error) {
      if (errorCodeOf(error) === 'NOT_FOUND') continue;
      busy.push(`${session.id} (status unreadable)`);
    }
  }
  return busy;
}

function hasActiveLiveSession(sessions: readonly NativeSessionInfo[]): boolean {
  return sessions.some(
    (session) =>
      session.state !== 'idle' ||
      Boolean(session.approvalModePending) ||
      Boolean(session.contextCompactions?.some((row) => row.status === 'pending')),
  );
}

/**
 * Periodically checks a skewed native host and retires it cleanly once every live session is
 * idle with no actively queued commands. Uses an unref'd, serialized timer and disarms itself
 * as soon as the host is retired or current.
 */
export class NativeHostDrainMonitor {
  private readonly pollIntervalMs: number;
  private readonly warmAfterRetire: boolean;
  private readonly workerKeepPolicy: RefreshAndRehydrateOptions['workerKeepPolicy'];
  private readonly onRehydrated: RefreshAndRehydrateOptions['onRehydrated'];
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private readonly onArmedChange?: (armed: boolean) => void;
  private readonly onHostStateChange?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private armed = false;
  private disposed = false;

  constructor(
    private readonly client: NativeHostDrainClient,
    options: NativeHostDrainMonitorOptions = {},
  ) {
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_NATIVE_HOST_DRAIN_POLL_MS);
    this.warmAfterRetire = options.warmAfterRetire ?? true;
    this.workerKeepPolicy = options.workerKeepPolicy;
    this.onRehydrated = options.onRehydrated;
    this.log = options.onLog ?? defaultDrainLog;
    this.onArmedChange = options.onArmedChange;
    this.onHostStateChange = options.onHostStateChange;
  }

  get isArmed(): boolean {
    return this.armed && !this.disposed;
  }

  /** Idempotent: arms periodic idle-drain checks until the stale host retires or becomes current. */
  arm(): void {
    if (this.disposed || this.armed) return;
    this.armed = true;
    this.scheduleNext();
    this.onArmedChange?.(true);
  }

  /** Stops future drain ticks without permanently disposing the monitor. */
  disarm(): void {
    const wasArmed = this.armed;
    this.armed = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (wasArmed) this.onArmedChange?.(false);
  }

  /** Permanent shutdown cleanup for node exit. */
  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  /** Serialized single check; concurrent invocations share the active check instead of overlapping. */
  tick(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.runOnce().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
      if (this.armed && !this.disposed) this.scheduleNext();
    });
    this.inFlight = run;
    return run;
  }

  private scheduleNext(): void {
    if (this.disposed || !this.armed || this.timer || this.inFlight) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  private targetStillSkewed(target: NativeHostDrainClient): boolean {
    try {
      return target.metadata().hostUpdatePending === true;
    } catch (error) {
      if (errorCodeOf(error) === 'NATIVE_SOURCE_UNAVAILABLE') return true;
      throw error;
    }
  }

  private primaryStillSkewed(): boolean {
    try {
      return this.client.primaryHostUpdatePending
        ? this.client.primaryHostUpdatePending()
        : this.targetStillSkewed(this.client);
    } catch (error) {
      if (errorCodeOf(error) === 'NATIVE_SOURCE_UNAVAILABLE') return true;
      throw error;
    }
  }

  /** An idle session that rules the refresh out; a worker policy decides at the refresh itself. */
  private keepsHost(session: NativeSessionInfo): boolean {
    if (session.workerManaged && this.workerKeepPolicy) return false;
    return drainIdleKeepReason(session) !== undefined;
  }

  private async drainTarget(
    target: NativeHostDrainClient,
    onBeforeWarm?: () => void,
  ): Promise<{ refreshed: boolean; unavailable: boolean }> {
    let live: NativeSessionInfo[];
    try {
      live = await target.liveSessions();
    } catch (error) {
      if (errorCodeOf(error) === 'NATIVE_SOURCE_UNAVAILABLE') {
        return { refreshed: false, unavailable: true };
      }
      throw error;
    }
    if (this.disposed || !this.armed || hasActiveLiveSession(live)) {
      return { refreshed: false, unavailable: false };
    }
    if (live.some((session) => this.keepsHost(session))) {
      return { refreshed: false, unavailable: false };
    }
    const result = await refreshAndRehydrateStaleHost(target, {
      allowAllIdleRunners: true,
      workerKeepPolicy: this.workerKeepPolicy,
      warmAfterRetire: this.warmAfterRetire,
      onRehydrated: this.onRehydrated,
      shouldContinue: () => !this.disposed,
      onBeforeWarm,
      onLog: this.log,
    });
    return { refreshed: result.refreshed, unavailable: false };
  }

  private async runOnce(): Promise<void> {
    if (this.disposed || !this.armed) return;
    try {
      if (!this.targetStillSkewed(this.client)) {
        this.disarm();
        return;
      }
      const evalClient = this.client.evalHostDrainClient?.();
      if (evalClient && this.targetStillSkewed(evalClient)) {
        const evalResult = await this.drainTarget(evalClient);
        if (evalResult.refreshed && !this.targetStillSkewed(this.client)) {
          this.disarm();
          return;
        }
      }
      if (this.disposed || !this.armed || (evalClient && !this.primaryStillSkewed())) {
        if (!this.targetStillSkewed(this.client)) this.disarm();
        else this.onHostStateChange?.();
        return;
      }
      const primaryResult = await this.drainTarget(this.client, () => {
        if (!evalClient || !this.targetStillSkewed(evalClient)) this.disarm();
      });
      if (primaryResult.unavailable) {
        if (!evalClient || !this.targetStillSkewed(evalClient)) this.disarm();
        else this.onHostStateChange?.();
        return;
      }
      if (!primaryResult.refreshed && !this.targetStillSkewed(this.client)) {
        this.disarm();
      } else if (this.armed) {
        // Always notify the deduplicated host-state sender while armed so external replacements
        // (for example the keeper restoring a crashed eval host onto the current capsule version)
        // clear stale gateway state without waiting for the primary host to drain.
        this.onHostStateChange?.();
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.log('warn', `[native] Deferred native host drain check failed: ${reason}`);
    }
  }
}
