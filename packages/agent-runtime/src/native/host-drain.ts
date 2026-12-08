import type {
  NativeConversationUpdate,
  NativeSessionCreateParams,
  NativeSessionInfo,
  NativeSessionReadResult,
  NativeSessionRequester,
} from '@farmslot/protocol';
import { isNativeReceiptActivelyQueued } from '@farmslot/protocol/native-session-models/queued-followups';

import { isNativeHostUnavailableError } from './host-unavailable.js';
import { type HostIdentity, requestHost } from './ipc.js';
import { NATIVE_WORKER_READ } from './worker-launch.js';

export const DEFAULT_NATIVE_HOST_DRAIN_POLL_MS = 10_000;

export interface NativeHostDrainClient {
  metadata(): { hostUpdatePending?: boolean };
  liveSessions(): Promise<NativeSessionInfo[]>;
  refreshStaleHost(
    policy?: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>,
    options?: { allowAllIdleRunners?: boolean },
  ): Promise<{ refreshed: boolean; busy: string[] }>;
  warm(): Promise<void>;
  create(
    owner: string,
    params: NativeSessionCreateParams,
    requester?: NativeSessionRequester,
    executable?: string,
  ): Promise<NativeSessionInfo>;
}

export interface NativeHostDrainMonitorOptions {
  pollIntervalMs?: number;
  warmAfterRetire?: boolean;
  onLog?: (level: 'info' | 'warn', message: string) => void;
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
 * Decide whether an idle live session must block automatic drain-on-idle host retirement.
 * Worker-managed sessions stay under gateway run-census control (`hostRelease`), and
 * standalone sessions that cannot be resumed automatically keep the host so drain never
 * drops an unresumable conversation.
 */
export function drainIdleKeepReason(session: NativeSessionInfo): string | undefined {
  if (session.workerManaged) return 'worker session managed by gateway';
  if (
    !session.capabilities.resume ||
    !session.nativeSessionId ||
    Boolean(session.capabilities.resumeUnavailableReason) ||
    session.nativeSessionHasInput === false
  ) {
    return 'session cannot be automatically resumed';
  }
  return undefined;
}

function createDrainRefreshPolicy(): {
  policy: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>;
  targets: () => NativeSessionInfo[];
} {
  let rehydrateTargets: NativeSessionInfo[] = [];
  return {
    policy: async (sessions) => {
      const kept = new Map<string, string>();
      const resumable: NativeSessionInfo[] = [];
      for (const session of sessions) {
        const reason = drainIdleKeepReason(session);
        if (reason) kept.set(session.id, reason);
        else resumable.push(session);
      }
      rehydrateTargets = kept.size === 0 ? resumable : [];
      return kept;
    },
    targets: () => rehydrateTargets,
  };
}

/** Build the resume launch parameters to re-hydrate a gracefully retired idle standalone session. */
export function buildDrainRehydrateLaunch(session: NativeSessionInfo): {
  params: NativeSessionCreateParams;
  requester?: NativeSessionRequester;
  executable?: string;
} {
  const params: NativeSessionCreateParams = {
    runner: session.runner,
    cwd: session.cwd,
    resumeSessionId: session.nativeSessionId,
    mode: session.mode,
    ...(session.model !== undefined ? { model: session.model } : {}),
    ...(session.approvalMode !== undefined ? { approvalMode: session.approvalMode } : {}),
    ...(session.effort !== undefined ? { effort: session.effort } : {}),
    ...(session.profileId !== undefined
      ? {
          profileId: session.profileId,
          ...(session.accountContextId !== undefined
            ? { accountContextId: session.accountContextId }
            : {}),
        }
      : {}),
    ...(session.resultSchema !== undefined ? { resultSchema: session.resultSchema } : {}),
  };
  const requester: NativeSessionRequester | undefined =
    session.requestedByPrincipalId !== undefined
      ? {
          principalId: session.requestedByPrincipalId,
          principalGeneration: session.requestedByPrincipalGeneration ?? 0,
        }
      : undefined;
  return {
    params,
    requester,
    ...(session.executable ? { executable: session.executable } : {}),
  };
}

/**
 * Periodically checks a skewed native host and retires it cleanly once every live session is
 * idle with no actively queued commands. Uses an unref'd, serialized timer and disarms itself
 * as soon as the host is retired or current.
 */
export class NativeHostDrainMonitor {
  private readonly pollIntervalMs: number;
  private readonly warmAfterRetire: boolean;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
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
    this.log =
      options.onLog ??
      ((level, message) => {
        if (level === 'warn') console.warn(message);
        else console.log(message);
      });
  }

  get isArmed(): boolean {
    return this.armed && !this.disposed;
  }

  /** Idempotent: arms periodic idle-drain checks until the stale host retires or becomes current. */
  arm(): void {
    if (this.disposed || this.armed) return;
    this.armed = true;
    this.scheduleNext();
  }

  /** Stops future drain ticks without permanently disposing the monitor. */
  disarm(): void {
    this.armed = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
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

  private hostStillSkewed(): boolean {
    try {
      return this.client.metadata().hostUpdatePending === true;
    } catch (error) {
      if (errorCodeOf(error) === 'NATIVE_SOURCE_UNAVAILABLE') return true;
      throw error;
    }
  }

  private async runOnce(): Promise<void> {
    if (this.disposed || !this.armed) return;
    try {
      if (!this.hostStillSkewed()) {
        this.disarm();
        return;
      }
      let live: NativeSessionInfo[];
      try {
        live = await this.client.liveSessions();
      } catch (error) {
        if (errorCodeOf(error) === 'NATIVE_SOURCE_UNAVAILABLE') {
          this.disarm();
          return;
        }
        throw error;
      }
      if (hasActiveLiveSession(live)) return;
      if (live.some((session) => drainIdleKeepReason(session) !== undefined)) return;
      const drain = createDrainRefreshPolicy();
      const { refreshed } = await this.client.refreshStaleHost(drain.policy, {
        allowAllIdleRunners: true,
      });
      if (!refreshed) {
        if (!this.hostStillSkewed()) this.disarm();
        return;
      }
      const rehydrateTargets = drain.targets();
      this.disarm();
      this.log(
        'info',
        rehydrateTargets.length > 0
          ? `[native] Retired stale native host on idle; starting current runtime and re-hydrating ${rehydrateTargets.length} idle session(s).`
          : '[native] Retired stale native host on idle; next launch starts the current runtime.',
      );
      if ((this.warmAfterRetire || rehydrateTargets.length > 0) && !this.disposed) {
        const warmed = await this.warmReplacement();
        if (warmed && rehydrateTargets.length > 0 && !this.disposed) {
          await this.rehydrateSessions(rehydrateTargets);
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.log('warn', `[native] Deferred native host drain check failed: ${reason}`);
    }
  }

  private async warmReplacement(): Promise<boolean> {
    try {
      await this.client.warm();
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (isNativeHostUnavailableError(error)) {
        this.log(
          'warn',
          `[native] Retired stale host on idle; replacement not ready yet (next launch will start it): ${reason}`,
        );
        return false;
      }
      this.log(
        'warn',
        `[native] Retired stale host on idle; replacement warm check reported: ${reason}`,
      );
      return false;
    }
  }

  private async rehydrateSessions(sessions: readonly NativeSessionInfo[]): Promise<void> {
    let restored = 0;
    for (const session of sessions) {
      if (this.disposed) return;
      try {
        const { params, requester, executable } = buildDrainRehydrateLaunch(session);
        await this.client.create(session.ownerPrincipalId, params, requester, executable);
        restored += 1;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const label = session.name ? `${session.id} (${session.name})` : session.id;
        this.log(
          'warn',
          `[native] Failed to re-hydrate idle session ${label} after host refresh: ${reason}`,
        );
      }
    }
    if (restored > 0) {
      this.log(
        'info',
        `[native] Re-hydrated ${restored}/${sessions.length} idle session(s) on refreshed native host.`,
      );
    }
  }
}
