import type {
  NativeSessionAnalyticsAccumulator,
  NativeSessionInfo,
  NativeSessionSubagentMetric,
} from '../rpc/native-session.js';
import type {
  NativeSessionActiveSubagent,
  NativeSessionActiveSubagents,
} from '../rpc/native-session-summary.js';

import { isSubagentActiveInSession } from './session-analytics-subagent-classify.js';

/** Rows a session carries; `activeSubagentCount` counts the rest retained in host analytics. */
export const NATIVE_SESSION_MAX_ACTIVE_SUBAGENTS = 12;

/** Whether the selected subagent is still running, including one evicted from retained analytics. */
export function isSubagentTimelineLive(
  id: string,
  session: Pick<NativeSessionInfo, 'state' | 'activeSubagents'>,
  analytics: { subagents?: readonly NativeSessionSubagentMetric[] } | null | undefined,
): boolean {
  const child = analytics?.subagents?.find((item) => item.id === id);
  if (child) return isSubagentActiveInSession(child, session.state);
  return (
    session.state !== 'closed' &&
    session.state !== 'failed' &&
    Boolean(session.activeSubagents?.some((item) => item.id === id))
  );
}

/**
 * The subagents a session is running now, from its folded analytics and never from a journal read
 * (ADR-079). Empty when none run, so an idle session's row carries neither field.
 */
export function activeSubagentSummary(
  analytics:
    | Pick<NativeSessionAnalyticsAccumulator, 'subagents' | 'evictedSubagentTotals'>
    | undefined,
  state: NativeSessionInfo['state'],
): NativeSessionActiveSubagents {
  const evicted = Object.values(analytics?.evictedSubagentTotals?.evictedActiveSnapshots ?? {});
  const activeSubagents: NativeSessionActiveSubagent[] = [];
  let activeSubagentCount = 0;
  // List retained analytics subagents first so clickable rows stay in the chat's subagent switcher.
  for (const child of [...(analytics?.subagents ?? []), ...evicted]) {
    if (!isSubagentActiveInSession({ ...child, status: child.status ?? 'running' }, state))
      continue;
    activeSubagentCount += 1;
    if (activeSubagents.length === NATIVE_SESSION_MAX_ACTIVE_SUBAGENTS) continue;
    activeSubagents.push({
      id: child.id,
      label: child.label ?? 'Subagent',
      ...(child.startedAt ? { startedAt: child.startedAt } : {}),
    });
  }
  return activeSubagentCount ? { activeSubagentCount, activeSubagents } : {};
}
