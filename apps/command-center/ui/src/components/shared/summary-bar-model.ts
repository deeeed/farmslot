import {
  type GitHubQuotaObservation,
  type GitHubRateLimitPayload,
  nativeSessionHasPendingRequest,
  type NativeSessionInfo,
  type RunListRow,
  type RunStatus,
} from '@farmslot/protocol';

/** Counts behind the slim activity bar's jump pills. */
export interface ShellActivityCounts {
  sessionsRunning: number;
  sessionsWaiting: number;
  runsActive: number;
  runsGated: number;
  /** The Needs You urgent count: waiting chats, urgent decisions, and human-gate runs. */
  needsYou: number;
}

/** Active-scope runs parked on the operator rather than progressing on their own. */
const GATED_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'blocked',
  'human-gating',
  'needs-decision',
  'paused',
  'review-failed',
]);

export interface ShellActivityInput {
  /** Standalone native sessions visible to this operator (worker-managed rows are skipped). */
  sessions: readonly Pick<
    NativeSessionInfo,
    'state' | 'workerManaged' | 'pendingRequestSince' | 'queuedCount'
  >[];
  /** Standalone sessions waiting on an approval or question (already Co-Pilot filtered). */
  waitingSessions: number;
  /** The attention feed includes unarchived failures. Running does not. */
  activeRuns: readonly Pick<RunListRow, 'status'>[];
  /** The Needs You urgent count (`shellNeedsYouCount`), shown as is. */
  needsYou: number;
}

export function shellActivityCounts(input: ShellActivityInput): ShellActivityCounts {
  const sessionsRunning = input.sessions.filter(
    (session) =>
      !session.workerManaged &&
      (session.state === 'running' ||
        (session.state === 'waiting' && !nativeSessionHasPendingRequest(session)) ||
        (session.state === 'idle' && (session.queuedCount ?? 0) > 0)),
  ).length;
  let runsActive = 0;
  let runsGated = 0;
  for (const run of input.activeRuns) {
    if (run.status === 'failed') continue;
    runsActive++;
    if (GATED_RUN_STATUSES.has(run.status)) runsGated++;
  }
  return {
    sessionsRunning,
    sessionsWaiting: input.waitingSessions,
    runsActive,
    runsGated,
    needsYou: input.needsYou,
  };
}

/** The quota chip shows only below this share of remaining requests. */
export const GITHUB_QUOTA_WARN_REMAINING_PCT = 20;
const GITHUB_QUOTA_CRIT_REMAINING_PCT = 5;

export interface GitHubQuotaView {
  resource: string;
  remaining: number;
  limit: number;
  pctRemaining: number;
  resetAt: string;
  expired: boolean;
  /** `null` while healthy: the bar renders no chip and the numbers live in connection details. */
  warning: 'warn' | 'crit' | 'error' | null;
  buckets: string;
}

function resourceLabel(resource: string | undefined): string {
  if (resource === 'graphql') return 'GraphQL';
  if (resource === 'core') return 'REST';
  return 'API';
}

/** Lowest live quota observation, classified for the warning-only chip. */
export function githubQuotaView(
  quota: GitHubRateLimitPayload | null,
  now = Date.now(),
): GitHubQuotaView | null {
  if (!quota) return null;
  const observations: GitHubQuotaObservation[] = quota.observations ?? [quota];
  const live = observations.filter((item) => Date.parse(item.resetAt) > now);
  const lowest = live.reduce(
    (worst, item) => (item.percentUsed > worst.percentUsed ? item : worst),
    live[0] ?? quota,
  );
  const expired = Date.parse(lowest.resetAt) <= now;
  const buckets = live
    .map((item) => `${item.resource ?? 'API'}: ${item.remaining}/${item.limit}`)
    .join('; ');
  const base = {
    resource: resourceLabel(lowest.resource),
    remaining: lowest.remaining,
    limit: lowest.limit,
    resetAt: lowest.resetAt,
    expired,
    buckets,
  };
  if (!(lowest.limit > 0)) return { ...base, pctRemaining: 0, warning: 'error' };
  const pctRemaining = Math.max(0, 100 - lowest.percentUsed);
  if (expired || pctRemaining >= GITHUB_QUOTA_WARN_REMAINING_PCT) {
    return { ...base, pctRemaining, warning: null };
  }
  return {
    ...base,
    pctRemaining,
    warning: pctRemaining < GITHUB_QUOTA_CRIT_REMAINING_PCT ? 'crit' : 'warn',
  };
}

/** Host part of a gateway URL for the compact connection pill. */
export function gatewayHostLabel(gatewayUrl: string): string {
  if (!gatewayUrl) return 'gateway';
  try {
    return new URL(gatewayUrl).host || gatewayUrl;
  } catch {
    // Not a parseable URL (e.g. a bare host): show it verbatim rather than hide it.
    return gatewayUrl;
  }
}
