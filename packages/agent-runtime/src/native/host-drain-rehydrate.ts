import type {
  NativeSessionCreateParams,
  NativeSessionInfo,
  NativeSessionRequester,
} from '@farmslot/protocol';

import { isNativeHostUnavailableError } from './host-unavailable.js';

export interface RefreshAndRehydrateClient {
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

export interface RefreshAndRehydrateOptions {
  /**
   * Optional keep policy for worker-managed idle sessions (e.g. gateway run-census control).
   * When omitted, all worker-managed sessions keep the stale host.
   */
  workerKeepPolicy?: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>;
  allowAllIdleRunners?: boolean;
  warmAfterRetire?: boolean;
  shouldContinue?: () => boolean;
  onBeforeWarm?: (rehydrateCount: number) => void;
  onRehydrated?: (session: NativeSessionInfo) => Promise<void> | void;
  onLog?: (level: 'info' | 'warn', message: string) => void;
}

export interface RefreshAndRehydrateResult {
  refreshed: boolean;
  busy: string[];
  warmed: boolean;
  rehydrateAttempted: number;
  rehydrated: number;
}

/**
 * Decide whether an idle standalone session cannot be automatically resumed after host retirement
 * and must therefore keep the stale host alive.
 */
export function standaloneResumeKeepReason(session: NativeSessionInfo): string | undefined {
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

/**
 * Decide whether an idle live session must block automatic drain-on-idle host retirement.
 * Worker-managed sessions stay under gateway run-census control (`hostRelease`), and
 * standalone sessions that cannot be resumed automatically keep the host so drain never
 * drops an unresumable conversation.
 */
export function drainIdleKeepReason(session: NativeSessionInfo): string | undefined {
  if (session.workerManaged) return 'worker session managed by gateway';
  return standaloneResumeKeepReason(session);
}

function createDrainRefreshPolicy(
  workerKeepPolicy?: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>,
): {
  policy: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>;
  targets: () => NativeSessionInfo[];
} {
  let rehydrateTargets: NativeSessionInfo[] = [];
  return {
    policy: async (sessions) => {
      const kept = new Map<string, string>();
      const resumable: NativeSessionInfo[] = [];
      const workers: NativeSessionInfo[] = [];
      for (const session of sessions) {
        if (session.workerManaged) {
          workers.push(session);
          continue;
        }
        const reason = standaloneResumeKeepReason(session);
        if (reason) kept.set(session.id, reason);
        else resumable.push(session);
      }
      if (workers.length > 0) {
        if (workerKeepPolicy) {
          for (const [id, reason] of await workerKeepPolicy(workers)) {
            kept.set(id, reason);
          }
        } else {
          for (const worker of workers) {
            kept.set(worker.id, 'worker session managed by gateway');
          }
        }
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

export function defaultDrainLog(level: 'info' | 'warn', message: string): void {
  if (level === 'warn') console.warn(message);
  else console.log(message);
}

async function warmReplacementHost(
  client: RefreshAndRehydrateClient,
  log: (level: 'info' | 'warn', message: string) => void,
): Promise<boolean> {
  try {
    await client.warm();
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (isNativeHostUnavailableError(error)) {
      log(
        'warn',
        `[native] Retired stale host on idle; replacement not ready yet (next launch will start it): ${reason}`,
      );
      return false;
    }
    log('warn', `[native] Retired stale host on idle; replacement warm check reported: ${reason}`);
    return false;
  }
}

async function rehydrateRetiredSessions(
  client: RefreshAndRehydrateClient,
  sessions: readonly NativeSessionInfo[],
  options: {
    shouldContinue: () => boolean;
    onRehydrated?: (session: NativeSessionInfo) => Promise<void> | void;
    log: (level: 'info' | 'warn', message: string) => void;
  },
): Promise<number> {
  let restored = 0;
  for (const session of sessions) {
    if (!options.shouldContinue()) return restored;
    try {
      const { params, requester, executable } = buildDrainRehydrateLaunch(session);
      const resumed = await client.create(session.ownerPrincipalId, params, requester, executable);
      restored += 1;
      if (options.onRehydrated) {
        try {
          await options.onRehydrated(resumed);
        } catch (hookError) {
          const hookReason = hookError instanceof Error ? hookError.message : String(hookError);
          options.log(
            'warn',
            `[native] Post-rehydrate hook failed for session ${resumed.id}: ${hookReason}`,
          );
        }
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const label = session.name ? `${session.id} (${session.name})` : session.id;
      options.log(
        'warn',
        `[native] Failed to re-hydrate idle session ${label} after host refresh: ${reason}`,
      );
    }
  }
  if (restored > 0) {
    options.log(
      'info',
      `[native] Re-hydrated ${restored}/${sessions.length} idle session(s) on refreshed native host.`,
    );
  }
  return restored;
}

/**
 * Retire a stale native host once its live sessions are idle and allowed by policy, warm the
 * replacement host, and immediately re-hydrate gracefully retired resumable standalone sessions
 * (including Co-Pilot and standalone chats) onto the refreshed host.
 */
export async function refreshAndRehydrateStaleHost(
  client: RefreshAndRehydrateClient,
  options: RefreshAndRehydrateOptions = {},
): Promise<RefreshAndRehydrateResult> {
  const log = options.onLog ?? defaultDrainLog;
  const shouldContinue = options.shouldContinue ?? (() => true);
  const warmAfterRetire = options.warmAfterRetire ?? true;
  const drain = createDrainRefreshPolicy(options.workerKeepPolicy);
  const { refreshed, busy } = await client.refreshStaleHost(
    // The last check before sessions are stopped: a service that is shutting down could not
    // bring them back.
    async (sessions) =>
      shouldContinue()
        ? drain.policy(sessions)
        : new Map(sessions.map(({ id }) => [id, 'the service is stopping'])),
    options.allowAllIdleRunners ? { allowAllIdleRunners: true } : undefined,
  );
  if (!refreshed) {
    return { refreshed: false, busy, warmed: false, rehydrateAttempted: 0, rehydrated: 0 };
  }
  const rehydrateTargets = drain.targets();
  options.onBeforeWarm?.(rehydrateTargets.length);
  log(
    'info',
    rehydrateTargets.length > 0
      ? `[native] Retired stale native host on idle; starting current runtime and re-hydrating ${rehydrateTargets.length} idle session(s).`
      : '[native] Retired stale native host on idle; next launch starts the current runtime.',
  );
  let warmed = false;
  let rehydrated = 0;
  if ((warmAfterRetire || rehydrateTargets.length > 0) && shouldContinue()) {
    warmed = await warmReplacementHost(client, log);
    if (warmed && rehydrateTargets.length > 0 && shouldContinue()) {
      rehydrated = await rehydrateRetiredSessions(client, rehydrateTargets, {
        shouldContinue,
        onRehydrated: options.onRehydrated,
        log,
      });
    }
  }
  return {
    refreshed: true,
    busy: [],
    warmed,
    rehydrateAttempted: rehydrateTargets.length,
    rehydrated,
  };
}
