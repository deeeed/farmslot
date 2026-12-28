import { Methods, type NativeSeatQuota, type NativeSessionListResult } from '@farmslot/protocol';

import { getNode } from '../fleet/machine-registry.js';
import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { ownsLocalNativeProfile } from '../security/native-owner.js';

const MIN_INSPECT_GAP_MS = 5_000;
const DEBOUNCE_MS = 1_000;

/**
 * List sessions with full ownership/authority checks:
 * - Local host verifies `ownsLocalNativeProfile(ownerId)` and reads `nativeSessionManager.list()`
 *   directly (skipping per-cwd Git enrichment).
 * - Remote nodes route through `routeNativeExecution` to preserve remote authority revalidation
 *   and returned session identity validation.
 */
async function listAuthorizedNodeSessions(
  nodeId: string,
  ownerId: string,
): Promise<NativeSessionListResult['sessions']> {
  if (nodeId === 'local') {
    if (!ownsLocalNativeProfile(ownerId)) return [];
    return nativeSessionManager.list(ownerId);
  }
  if (!getNode(nodeId)) return [];
  const result = (await routeNativeExecution(ownerId, Methods.NATIVE_SESSION_LIST, {
    executionNodeId: nodeId,
  })) as NativeSessionListResult;
  return Array.isArray(result?.sessions) ? result.sessions : [];
}

/**
 * Bounded watcher that reacts to native session changes and ingests newly emitted
 * `latestQuota` updates through authoritative native routing.
 */
export function startLiveQuotaWatcher(
  onQuota: (input: {
    machine: string;
    runner: string;
    profileId?: string;
    quota: NativeSeatQuota;
  }) => { fenced: boolean; resetsAt: string | null },
  /** Every session of a changed owner, as its usage and profile are now. */
  onSession: (
    machine: string,
    session: NativeSessionListResult['sessions'][number],
  ) => void = () => {},
): () => void {
  const seenQuotaBySession = new Map<string, string>();
  const lastInspectByKey = new Map<string, number>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();

  const inspect = async (nodeId: string, ownerId: string) => {
    const key = `${nodeId}:${ownerId}`;
    if (inFlight.has(key)) return;
    if (nodeId !== 'local' && !getNode(nodeId)) return;
    inFlight.add(key);
    lastInspectByKey.set(key, Date.now());
    try {
      const sessions = await listAuthorizedNodeSessions(nodeId, ownerId);
      for (const session of sessions) {
        onSession(nodeId, session);
        const quota = session.latestQuota;
        if (!quota?.windows.length) continue;
        if (seenQuotaBySession.get(session.id) === quota.observedAt) continue;
        const result = onQuota({
          machine: nodeId,
          runner: session.runner,
          profileId: session.profileId,
          quota,
        });
        // Keep unresolved exhausted updates uncached so the next tick/snapshot can fence them.
        if (result.fenced || !result.resetsAt) {
          seenQuotaBySession.set(session.id, quota.observedAt);
        }
      }
      if (seenQuotaBySession.size > 512) {
        const first = seenQuotaBySession.keys().next().value;
        if (first) seenQuotaBySession.delete(first);
      }
    } catch (error) {
      // Best-effort live acceleration; background fleet probes remain authoritative.
      console.warn(
        `[providerAccounts] live quota inspect failed for ${nodeId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      inFlight.delete(key);
    }
  };

  const stopChanges = onAnyNativeSessionChange((nodeId, ownerId) => {
    const key = `${nodeId}:${ownerId}`;
    if (pendingTimers.has(key)) return;
    const elapsed = Date.now() - (lastInspectByKey.get(key) ?? 0);
    const delay = Math.max(DEBOUNCE_MS, MIN_INSPECT_GAP_MS - elapsed);
    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      void inspect(nodeId, ownerId);
    }, delay);
    timer.unref?.();
    pendingTimers.set(key, timer);
  });

  return () => {
    stopChanges();
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
  };
}
