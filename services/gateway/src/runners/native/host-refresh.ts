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
 * Primary worker roles whose idle session waits for a person while the run is still in a
 * dispatch/monitor-owned phase (the monitor's resume decision). Once the run moves past
 * monitor (reviewing, fixing, reconciling, completing, human-gating, needs-decision,
 * ci-watching, review-failed) or the worker context itself is complete, stopping its idle
 * process no longer blocks on a person: review-fix and operator instructions resume the saved
 * conversation on demand.
 */
const PRIMARY_WORKER_ROLES: ReadonlySet<AgentRole> = new Set(['primary', 'dev', 'fix-bug']);

const PRIMARY_WORKER_KEEP_STATUSES: ReadonlySet<RunStatus> = new Set([
  'created',
  'grading',
  'writing-task',
  'slot-finding',
  'preparing',
  'dispatching',
  'monitoring',
  'paused',
  'blocked',
]);

/** Run statuses where an incomplete `ci-fix` worker has no automatic resume and keeps the host. */
const CI_FIX_KEEP_STATUSES: ReadonlySet<RunStatus> = new Set(['ci-watching', 'paused', 'blocked']);

function workerKeepReason(run: Run, context: AgentContext): string | undefined {
  if (run.reviewWorkspaceTarget) return `static review workspace of run ${run.id.slice(0, 8)}`;
  if (context.status === 'complete') return undefined;
  if (PRIMARY_WORKER_ROLES.has(context.role) && PRIMARY_WORKER_KEEP_STATUSES.has(run.status))
    return `${context.role} worker of run ${run.id.slice(0, 8)}`;
  if (context.role === 'ci-fix' && CI_FIX_KEEP_STATUSES.has(run.status))
    return `${context.role} worker of run ${run.id.slice(0, 8)}`;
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
    onLog: log,
  });
  if (result.refreshed && result.warmed && result.rehydrateAttempted === 0) {
    log('info', '[native] refreshed the local host onto the current runtime');
  } else if (!result.refreshed && result.busy.length) {
    log('warn', `[native] local host refresh waits for: ${result.busy.join('; ')}`);
  }
  return result;
}
