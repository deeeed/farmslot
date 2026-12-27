import {
  NATIVE_WORKER_ENSURE,
  type RefreshAndRehydrateClient,
  type RefreshAndRehydrateResult,
  refreshAndRehydrateStaleHost,
} from '@farmslot/agent-runtime/native';
import {
  type AgentContext,
  type AgentRole,
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type Run,
  type RunStatus,
} from '@farmslot/protocol';

/**
 * Exhaustive per-RunStatus retention policy for idle native workers during a host refresh.
 *
 * Primary worker roles (`primary`, `dev`, `fix-bug`) wait for a person while the run is still
 * in a dispatch/monitor-owned phase (or paused/blocked). Once the run moves past monitor
 * (`reviewing`, `fixing`, `reconciling`, `completing`, `human-gating`, `needs-decision`,
 * `ci-watching`, `review-failed`) or the worker context itself is complete, stopping its idle
 * process no longer blocks on a person: review-fix and operator instructions resume the saved
 * conversation on demand.
 *
 * Incomplete `ci-fix` workers keep the host while the run is in `ci-watching`, `paused`, or
 * `blocked`, where they have no automatic resume.
 *
 * Using an exhaustive `Record<RunStatus, ...>` and `Record<AgentRole, ...>` forces any newly
 * added status or role to be explicitly classified at compile time.
 */
type WorkerKeepPolicy = 'keep' | 'release';
type WorkerRefreshRoleBucket = 'primaryWorker' | 'ciFixWorker' | 'release';

interface RunStatusHostRefreshPolicy {
  readonly primaryWorker: WorkerKeepPolicy;
  readonly ciFixWorker: WorkerKeepPolicy;
}

const AGENT_ROLE_REFRESH_BUCKET = {
  primary: 'primaryWorker',
  dev: 'primaryWorker',
  'fix-bug': 'primaryWorker',
  'ci-fix': 'ciFixWorker',
  review: 'release',
  'review-fix': 'release',
  subtask: 'release',
} as const satisfies Record<AgentRole, WorkerRefreshRoleBucket>;

const RUN_STATUS_HOST_REFRESH_POLICY = {
  created: { primaryWorker: 'keep', ciFixWorker: 'release' },
  grading: { primaryWorker: 'keep', ciFixWorker: 'release' },
  'writing-task': { primaryWorker: 'keep', ciFixWorker: 'release' },
  'slot-finding': { primaryWorker: 'keep', ciFixWorker: 'release' },
  preparing: { primaryWorker: 'keep', ciFixWorker: 'release' },
  dispatching: { primaryWorker: 'keep', ciFixWorker: 'release' },
  monitoring: { primaryWorker: 'keep', ciFixWorker: 'release' },
  reviewing: { primaryWorker: 'release', ciFixWorker: 'release' },
  fixing: { primaryWorker: 'release', ciFixWorker: 'release' },
  'review-failed': { primaryWorker: 'release', ciFixWorker: 'release' },
  reconciling: { primaryWorker: 'release', ciFixWorker: 'release' },
  completing: { primaryWorker: 'release', ciFixWorker: 'release' },
  'human-gating': { primaryWorker: 'release', ciFixWorker: 'release' },
  'needs-decision': { primaryWorker: 'release', ciFixWorker: 'release' },
  'ci-watching': { primaryWorker: 'release', ciFixWorker: 'keep' },
  paused: { primaryWorker: 'keep', ciFixWorker: 'keep' },
  blocked: { primaryWorker: 'keep', ciFixWorker: 'keep' },
  done: { primaryWorker: 'release', ciFixWorker: 'release' },
  failed: { primaryWorker: 'release', ciFixWorker: 'release' },
  cancelled: { primaryWorker: 'release', ciFixWorker: 'release' },
} as const satisfies Record<RunStatus, RunStatusHostRefreshPolicy>;

function workerKeepReason(run: Run, context: AgentContext): string | undefined {
  if (run.reviewWorkspaceTarget) return `static review workspace of run ${run.id.slice(0, 8)}`;
  if (context.status === 'complete') return undefined;
  const bucket = AGENT_ROLE_REFRESH_BUCKET[context.role];
  if (!bucket || bucket === 'release') return undefined;
  const statusPolicy = RUN_STATUS_HOST_REFRESH_POLICY[run.status];
  // Fail closed on unrecognized persisted statuses from another version instead of throwing.
  if (!statusPolicy || statusPolicy[bucket] === 'keep') {
    return `${context.role} worker of run ${run.id.slice(0, 8)}`;
  }
  return undefined;
}

/**
 * Idle sessions on one execution node (the gateway's own by default) a host refresh must not
 * stop, with the reason. A refresh stops idle runners and their next use resumes the saved
 * identity: on their own for warm reviewers, review fixes and worker messages; from the user's
 * own surface for Command Center chat and the Co-Pilot. Active running turns are always
 * protected by the host drain check; an active run's static review workspace (operator replay)
 * and a worker still in its monitor/CI-fix phase would wait for a person instead, so they keep
 * the host.
 */
export function sessionsNeedingAPerson(
  runs: readonly Run[],
  sessions: readonly Pick<NativeSessionInfo, 'id'>[],
  executionNodeId = 'local',
): Map<string, string> {
  const live = new Set(sessions.map((session) => session.id));
  const kept = new Map<string, string>();
  for (const run of runs) {
    if (isTerminalRunStatus(run.status)) continue;
    for (const context of run.agentContexts ?? []) {
      const binding = context.nativeSession;
      if (!binding || !live.has(binding.sessionId)) continue;
      if ((binding.executionNodeId ?? 'local') !== executionNodeId) continue;
      const reason = workerKeepReason(run, context);
      if (reason) kept.set(binding.sessionId, reason);
    }
  }
  return kept;
}

/**
 * The owner's sessions bound on an execution node that a launch there may stop to refresh its
 * host: every bound session the keep rule above doesn't keep. The node keeps every session not
 * listed, so unbound sessions (Command Center chat, standalone) and new ones keep its host.
 */
export function nodeReleasedSessions(
  runs: readonly Run[],
  executionNodeId: string,
  owner: string,
): string[] {
  const bound = new Set<string>();
  for (const run of runs)
    for (const context of run.agentContexts ?? []) {
      const binding = context.nativeSession;
      if (binding?.executionNodeId === executionNodeId && binding.ownerPrincipalId === owner)
        bound.add(binding.sessionId);
    }
  const kept = sessionsNeedingAPerson(
    runs,
    [...bound].map((id) => ({ id })),
    executionNodeId,
  );
  return [...bound].filter((id) => !kept.has(id));
}

/**
 * One node launch's release list. An ensure may target a live session it would then find
 * stopped, so its own session is never on it.
 */
export function nodeLaunchRelease(
  runs: readonly Run[],
  executionNodeId: string,
  owner: string,
  method: string,
  params: Record<string, unknown>,
): string[] {
  const target =
    (method === Methods.NATIVE_SESSION_ENSURE || method === NATIVE_WORKER_ENSURE) &&
    typeof params.sessionId === 'string'
      ? params.sessionId
      : undefined;
  return nodeReleasedSessions(runs, executionNodeId, owner).filter((id) => id !== target);
}

/** The gateway's policy: the sessions its active runs still need a person to resume. */
export async function gatewayNativeRefreshPolicy(
  sessions: NativeSessionInfo[],
): Promise<ReadonlyMap<string, string>> {
  // Only a census with live sessions looks at runs; a busy result is reused for a few seconds.
  if (!sessions.length) return new Map();
  const { getAllRuns } = await import('../../runs/store.js');
  return sessionsNeedingAPerson(getAllRuns(), sessions);
}

/**
 * Refresh the gateway-local stale native host on startup, warm the replacement host, and
 * immediately re-hydrate any gracefully retired idle resumable standalone/Co-Pilot sessions.
 */
export async function refreshGatewayLocalNativeHost(
  client: RefreshAndRehydrateClient,
  options: {
    workerKeepPolicy?: (sessions: NativeSessionInfo[]) => Promise<ReadonlyMap<string, string>>;
    onRehydrated?: (session: NativeSessionInfo) => Promise<void> | void;
    shouldContinue?: () => boolean;
    onLog?: (level: 'info' | 'warn', message: string) => void;
  } = {},
): Promise<RefreshAndRehydrateResult> {
  const log =
    options.onLog ??
    ((level, message) => {
      if (level === 'warn') console.warn(message);
      else console.log(message);
    });
  const result = await refreshAndRehydrateStaleHost(client, {
    workerKeepPolicy: options.workerKeepPolicy ?? gatewayNativeRefreshPolicy,
    warmAfterRetire: true,
    onRehydrated: options.onRehydrated,
    shouldContinue: options.shouldContinue,
    onLog: log,
  });
  if (result.refreshed && result.warmed && result.rehydrateAttempted === 0) {
    log('info', '[native] refreshed the local host onto the current runtime');
  } else if (!result.refreshed && result.busy.length) {
    log('warn', `[native] local host refresh waits for: ${result.busy.join('; ')}`);
  }
  return result;
}
