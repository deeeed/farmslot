import {
  type AccountUsageSegment,
  ANALYTICS_RECORD_SCHEMA_VERSION,
  type AnalyticsSessionSource,
  type NativeSessionInfo,
  type SessionAnalyticsRecord,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { readMachinePoolSnapshot } from '../fleet/machine-pool-snapshot.js';
import { resolveUsageBilling } from '../runners/usage-billing.js';

import { noteNativeAccountUsage } from './account-attribution.js';
import { appendAnalyticsRecord } from './analytics-sink.js';
import { buildNativeSessionUsage } from './analytics-usage.js';

// Native chat and Co-Pilot sessions: one `kind: 'session'` sink record when a session closes or
// rotates, with the same usage block as runs so their spend rolls up beside pipeline work.

type ClosedSession = Pick<
  NativeSessionInfo,
  | 'id'
  | 'executionNodeId'
  | 'cwd'
  | 'runner'
  | 'model'
  | 'observedModel'
  | 'name'
  | 'workerManaged'
  | 'liveUsage'
  | 'workLinks'
  | 'profileId'
  | 'startedAt'
  | 'customEnvironment'
>;

/**
 * Usage already recorded per session by this gateway. Several close paths can observe one close;
 * a resumed conversation that spends more and closes again records its new cumulative usage
 * (the query keeps the latest record per session).
 */
const recorded = new Map<string, string>();

/** Pool workspace containing `cwd`, once per close; slot count is bounded by fleet config. */
async function projectForWorkspace(executionNodeId: string, cwd: string): Promise<string | null> {
  const snapshot = readMachinePoolSnapshot();
  const machines = executionNodeId === 'local' ? snapshot.localMachines : [executionNodeId];
  for (const machine of machines) {
    for (const { pool } of snapshot.entriesByMachine.get(machine) ?? []) {
      for (const slot of Array.isArray(pool.slots) ? pool.slots : []) {
        if (!slot.repo) continue;
        const vars = await loadSlotVars(slot.id, snapshot.poolBySlot.get(slot.id) ?? []);
        const root = vars.remoteRepo;
        if (root && (cwd === root || cwd.startsWith(`${root}/`))) return vars.projectName;
      }
    }
  }
  return null;
}

function sessionHost(executionNodeId: string): string {
  if (executionNodeId !== 'local') return executionNodeId;
  return readMachinePoolSnapshot().localMachines[0] ?? 'local';
}

/** Build the sink record for a closed session, or null when it reported no usage. */
export function buildSessionAnalyticsRecord(
  session: ClosedSession,
  source: AnalyticsSessionSource,
  context: {
    project: string;
    host: string;
    ts: string;
    accounts?: readonly AccountUsageSegment[];
  },
): SessionAnalyticsRecord | null {
  const live = session.liveUsage;
  if (session.workerManaged || !live) return null;
  const model = live.model ?? session.observedModel ?? session.model ?? null;
  // `local-free` is the runtime's structured local-inference flag on the usage itself.
  const billing =
    live.costSource === 'local-free' ? 'local' : resolveUsageBilling(session.runner, model);
  const usage = buildNativeSessionUsage(live, billing, model, context.accounts);
  if (!usage) return null;
  return {
    schemaVersion: ANALYTICS_RECORD_SCHEMA_VERSION,
    kind: 'session',
    ts: context.ts,
    sessionId: session.id,
    source,
    project: context.project,
    host: context.host,
    runner: session.runner,
    model,
    title: session.name ?? null,
    usage,
  };
}

/** Append one record for a closed native session. Later observations of the same close no-op. */
export async function recordNativeSessionAnalytics(
  session: ClosedSession,
  source: AnalyticsSessionSource,
): Promise<void> {
  const key = `${session.executionNodeId}\u0000${session.id}`;
  const usageKey = JSON.stringify(session.liveUsage ?? null);
  if (recorded.get(key) === usageKey) return;
  const project =
    session.workLinks?.project ??
    (await projectForWorkspace(session.executionNodeId, session.cwd)) ??
    'unattributed';
  const accounts = await noteNativeAccountUsage(session.executionNodeId, session);
  const record = buildSessionAnalyticsRecord(session, source, {
    ...(accounts ? { accounts } : {}),
    project,
    host: sessionHost(session.executionNodeId),
    // The last usage observation dates the spend, so re-observing a closed session after a
    // restart rewrites the same record instead of moving it into the current window.
    ts: session.liveUsage?.observedAt ?? new Date().toISOString(),
  });
  if (!record || recorded.get(key) === usageKey) return;
  const previous = recorded.get(key);
  recorded.set(key, usageKey);
  try {
    await appendAnalyticsRecord(record);
  } catch (error) {
    // Let a later close observation retry the write.
    if (previous === undefined) recorded.delete(key);
    else recorded.set(key, previous);
    throw error;
  }
}

/**
 * Fire-and-forget entry for close paths. A telemetry write must not fail a close the host has
 * already confirmed, so the failure is reported and the close stands. A session the host no
 * longer knows (`NOT_FOUND`) has nothing left to record.
 */
export function noteNativeSessionAnalytics(
  read: () => Promise<ClosedSession | undefined>,
  source: AnalyticsSessionSource,
): void {
  void read()
    .catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND')
        return undefined;
      throw error;
    })
    .then((session) => (session ? recordNativeSessionAnalytics(session, source) : undefined))
    .catch((error: unknown) => {
      console.warn(
        `[analytics] native session record failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
}
