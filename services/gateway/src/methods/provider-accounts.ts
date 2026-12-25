/**
 * Provider subscription snapshot for fleet UI — per machine × runner.
 * Built via {@link getHostRunnerSubscriptions} on {@link RunnerStatusProvider}.
 */

import {
  canonicalAccountIdentity,
  exhaustedWindowResetsAt,
  Methods,
  type NativeSeatQuota,
  type NativeSessionListResult,
  type ProviderAccountsSnapshotParams,
  type ProviderAccountsSnapshotResult,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerCoolingEntry,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/exec.js';
import { getNode } from '../fleet/machine-registry.js';
import { loadFleetStatus } from '../fleet/state.js';
import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
import {
  ProviderAccountObservation,
  type ProviderAccountsReadInterest,
  type ProviderSeatRunnerSample,
  type ProviderSeatSample,
} from '../resources/provider-account-observation.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { hostListEligibleLabels } from '../runners/provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { collectRunnerSeats, joinSeatUsage } from '../runners/runner-seats.js';
import {
  FLEET_SUBSCRIPTION_RUNNERS,
  getHostRunnerSubscriptions,
  type RunnerActiveSubscription,
} from '../runners/status-provider.js';
import {
  findActiveExhaustion,
  loadExhaustionLedger,
  markAccountExhausted,
} from '../runners/usage-exhaustion-ledger.js';

function statusFromSubscription(
  sub: RunnerActiveSubscription,
): ProviderRunnerAccountStatus['status'] {
  if (sub.inventory) {
    if (sub.inventory.status === 'unavailable') return 'error';
    if (sub.inventory.status === 'unsupported') return 'unsupported';
    if (!sub.supportsAccountBinding) return sub.inventory.accounts.length ? 'ambient' : 'unknown';
  }
  if (sub.source === 'error' && !sub.accountEmail && !sub.accountLabel) return 'error';
  if (sub.source === 'unsupported' && !sub.accountEmail) return 'unsupported';
  if (sub.supportsAccountBinding) {
    if (sub.accountLabel && sub.accountLabel !== 'ambient' && sub.source !== 'ambient') {
      return 'bound';
    }
    return 'ambient';
  }
  if (sub.accountEmail || sub.usedPercent != null || sub.remainingPercent != null) {
    return 'ambient';
  }
  return 'unsupported';
}

function usageFromSubscription(sub: RunnerActiveSubscription): ProviderRunnerUsageMirror | null {
  if (
    !sub.accountEmail &&
    !sub.authHealth &&
    sub.remainingPercent == null &&
    sub.usedPercent == null &&
    !sub.resetsAt &&
    !sub.loginMethod &&
    !sub.error
  ) {
    return null;
  }
  const accountIdentity =
    sub.accountIdentity ?? canonicalAccountIdentity(sub.runner, { email: sub.accountEmail });
  return {
    accountEmail: sub.accountEmail,
    ...(accountIdentity ? { accountIdentity } : {}),
    ...(sub.loginExpiresAt !== undefined ? { loginExpiresAt: sub.loginExpiresAt } : {}),
    ...(sub.authHealth ? { authHealth: sub.authHealth } : {}),
    remainingPercent: sub.remainingPercent,
    usedPercent: sub.usedPercent,
    resetsAt: sub.resetsAt,
    ...(sub.windows?.length ? { windows: sub.windows } : {}),
    loginMethod: sub.loginMethod,
    // Prefer status-provider source (native auth / codexbar / bind).
    source:
      sub.source === 'claude-auth' ||
      sub.source === 'grok-auth' ||
      sub.source === 'codex-auth' ||
      sub.source === 'cursor-auth' ||
      sub.source === 'antigravity-auth' ||
      sub.source === 'codexbar' ||
      sub.source === 'farmslot-bind' ||
      sub.source === 'active-profile' ||
      sub.source === 'ambient'
        ? sub.source
        : sub.codexBarProviderId
          ? 'codexbar'
          : null,
    ...(sub.error ? { error: sub.error } : {}),
  };
}

function canonicalKeysForUsage(
  runner: string,
  usage: Pick<ProviderRunnerUsageMirror, 'accountIdentity' | 'accountEmail'> | null | undefined,
): string[] {
  if (!usage) return [];
  const keys = new Set<string>();
  const primary = usage.accountIdentity?.trim().toLowerCase();
  if (primary) keys.add(primary);
  const byEmail = canonicalAccountIdentity(runner, { email: usage.accountEmail });
  if (byEmail) keys.add(byEmail);
  return [...keys];
}

function recordExhaustedMirror(
  runner: string,
  label: string,
  mirror: ProviderRunnerUsageMirror | null | undefined,
  nowMs: number,
  home?: string,
): boolean {
  const resetsAt = mirror?.windows?.length ? exhaustedWindowResetsAt(mirror.windows, nowMs) : null;
  if (!resetsAt) return false;
  const accountIdentities = canonicalKeysForUsage(runner, mirror);
  if (!accountIdentities.length && label === AMBIENT_ACCOUNT_LABEL && runner !== 'codex') {
    return false;
  }
  markAccountExhausted({
    label: accountIdentities[0] ?? label,
    provider: runner,
    accountIdentities,
    resetsAt,
    ...(home ? { home } : {}),
    now: () => nowMs,
  });
  return true;
}

/** Merge local host cooling with gateway canonical-identity exhaustion fences for any runner. */
export function mergeIdentityCooling(
  row: Pick<ProviderRunnerAccountStatus, 'runner' | 'activeLabel' | 'usage' | 'seats'>,
  localCooling: readonly ProviderRunnerCoolingEntry[] = [],
  options: { home?: string; now?: () => number } = {},
): ProviderRunnerCoolingEntry[] {
  const byLabel = new Map<string, ProviderRunnerCoolingEntry>();
  for (const entry of localCooling) byLabel.set(entry.label, entry);
  const ledger = loadExhaustionLedger(options.home);
  const now = options.now ?? Date.now;
  const check = (label: string, keys: readonly string[]) => {
    if (!keys.length) return;
    const hit = findActiveExhaustion(keys, { provider: row.runner, ledger, now });
    if (!hit) return;
    const existing = byLabel.get(label);
    if (
      !existing ||
      (hit.expiresAt && (!existing.expiresAt || hit.expiresAt > existing.expiresAt))
    ) {
      byLabel.set(label, { label, tier: hit.tier, expiresAt: hit.expiresAt });
    }
  };
  const hostKeys = canonicalKeysForUsage(row.runner, row.usage);
  check(row.activeLabel ?? AMBIENT_ACCOUNT_LABEL, hostKeys);
  for (const seat of row.seats ?? []) {
    if (!seat.seat) continue;
    const seatKeys = canonicalKeysForUsage(row.runner, seat);
    check(seat.seat.profile, seatKeys);
  }
  return [...byLabel.values()];
}

async function coolingForCodex(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<{ entries: ProviderRunnerCoolingEntry[] } | { failed: true }> {
  try {
    if (isLocal(vars.host, vars.machine)) {
      const ledger = loadExhaustionLedger();
      const now = Date.now();
      return {
        entries: Object.values(ledger.entries)
          .filter(
            (e) =>
              e.provider === 'codex' && !e.label.includes(':') && Date.parse(e.expiresAt) > now,
          )
          .map((e) => ({ label: e.label, tier: e.tier, expiresAt: e.expiresAt })),
      };
    }
    const listed = await hostListEligibleLabels({ vars, provider: 'codex' });
    const coolingSet = new Set(listed.all.filter((l) => !listed.eligible.includes(l)));
    return { entries: [...coolingSet].map((label) => ({ label })) };
  } catch (err) {
    // Optional enrichment: the row keeps its last ledger and reports a stale cooling source.
    console.warn(`[providerAccounts.snapshot] cooling probe failed: ${(err as Error).message}`);
    return { failed: true };
  }
}

function unavailableRunners(
  status: ProviderRunnerAccountStatus['status'],
  error?: string,
): ProviderRunnerAccountStatus[] {
  return FLEET_SUBSCRIPTION_RUNNERS.map((runner) => ({
    runner,
    status,
    inventory: {
      status: 'unavailable',
      scope: 'host-default',
      accounts: [],
      error: 'Execution host unavailable',
    },
    activeLabel: null,
    ...(error ? { error } : { source: null }),
    usage: null,
  }));
}

async function sampleMachine(machine: string, slotId: string): Promise<ProviderSeatSample> {
  let vars: Awaited<ReturnType<typeof loadSlotVars>>;
  try {
    vars = await loadSlotVars(slotId);
  } catch (err) {
    return {
      hostUnavailable: true,
      runners: unavailableRunners('error', (err as Error).message).map(
        (row): ProviderSeatRunnerSample => ({
          row,
          identity: 'failed',
          quota: 'failed',
          ...(row.runner === 'codex' ? { cooling: 'failed' } : {}),
        }),
      ),
    };
  }

  const [subs, cooling] = await Promise.all([
    getHostRunnerSubscriptions(vars, { machineId: machine }),
    coolingForCodex(vars),
  ]);

  const seatRows = await Promise.all(
    subs.map((sub) => collectRunnerSeats(vars, sub.runner, sub.accountLabel)),
  );
  const nowMs = Date.now();
  let recordedFleetFence = false;
  const runners = subs.map((sub, index): ProviderSeatRunnerSample => {
    const status = statusFromSubscription(sub);
    const localCodexEntries = sub.runner === 'codex' && 'entries' in cooling ? cooling.entries : [];
    const seats = seatRows[index];
    const joined = joinSeatUsage(usageFromSubscription(sub), seats ?? []);
    if (
      recordExhaustedMirror(
        sub.runner,
        sub.accountLabel ?? AMBIENT_ACCOUNT_LABEL,
        joined.usage,
        nowMs,
      )
    ) {
      recordedFleetFence = true;
    }
    for (const seat of joined.seats) {
      if (
        recordExhaustedMirror(sub.runner, seat.seat?.profile ?? AMBIENT_ACCOUNT_LABEL, seat, nowMs)
      ) {
        recordedFleetFence = true;
      }
    }
    const baseRow: ProviderRunnerAccountStatus = {
      runner: sub.runner,
      ...(sub.inventory ? { inventory: sub.inventory } : {}),
      status,
      activeLabel: sub.accountLabel,
      source: sub.source,
      usage: joined.usage,
      ...(joined.seats.length ? { seats: joined.seats } : {}),
      ...(sub.error && status === 'error' ? { error: sub.error } : {}),
    };
    const mergedCooling = mergeIdentityCooling(baseRow, localCodexEntries, { now: () => nowMs });
    return {
      row: {
        ...baseRow,
        ...(mergedCooling.length ? { cooling: mergedCooling } : {}),
      },
      ...sub.outcome,
      // A live native read is the active seat's quota; a failed host-level probe is then moot.
      ...(joined.nativeRead ? { quota: 'observed' as const } : {}),
      ...(seats ? {} : { seats: 'failed' as const }),
      ...(sub.runner === 'codex' ? { cooling: 'entries' in cooling ? 'observed' : 'failed' } : {}),
    };
  });
  if (recordedFleetFence) {
    observation.syncCooling((_m, row) => mergeIdentityCooling(row, row.cooling));
  }
  return { runners };
}

let hasVisibleInterest: (machine: string) => boolean = () => false;
let notifyChanged: (machine: string) => void = () => {};
let activeObservation: object | undefined;

// Probing one machine can take ~20s (identity + CodexBar CLI invocations, plus
// remote hosts over SSH) — far past interactive request budgets. Legacy reads
// serve the last snapshot and refresh in the background; `forceRefresh` waits
// for (or joins) a live probe so a UI poll cannot stack CLI invocations.
const observation = new ProviderAccountObservation({
  topology: async () => {
    const fleet = await loadFleetStatus(false, true);
    const machines = new Map<string, string>();
    for (const slot of fleet.slots)
      if (!machines.has(slot.machine)) machines.set(slot.machine, slot.slot);
    return machines;
  },
  sample: sampleMachine,
  unknown: (machine) => ({
    machine,
    checkedAt: '',
    reachable: false,
    runners: unavailableRunners('unknown'),
  }),
  hasInterest: (machine) => hasVisibleInterest(machine),
  isConnected: (machine) => isLocal(undefined, machine) || Boolean(getNode(machine)),
  changed: (machine) => notifyChanged(machine),
});

function resolveCanonicalIdentitiesFromSnapshots(
  machine: string,
  runner: string,
  profileId?: string,
): string[] {
  const snapshots = observation.retainedSnapshots();
  const snap =
    snapshots.find((item) => item.machine === machine) ??
    (machine === 'local' ? snapshots.find((item) => isLocal(undefined, item.machine)) : undefined);
  const row = snap?.runners.find((item) => item.runner === runner);
  if (!row) return [];
  const label = profileId ?? AMBIENT_ACCOUNT_LABEL;
  const seat = row.seats?.find((entry) => entry.seat?.profile === label);
  const keys = canonicalKeysForUsage(runner, seat);
  if (keys.length) return keys;
  return canonicalKeysForUsage(runner, row.usage);
}

/**
 * Ingest a live quota update emitted by a running native session (e.g. Claude `rate_limit_event`).
 * Immediately fences the canonical account identity across all connected fleet nodes until `resetsAt`.
 */
export function ingestLiveQuotaUpdate(options: {
  machine: string;
  runner: string;
  profileId?: string;
  accountIdentities?: readonly string[];
  quota: NativeSeatQuota;
  home?: string;
  now?: () => number;
}): { fenced: boolean; resetsAt: string | null; identities: string[] } {
  const now = options.now ?? Date.now;
  const nowMs = now();
  const resetsAt = exhaustedWindowResetsAt(options.quota.windows, nowMs);
  if (!resetsAt) return { fenced: false, resetsAt: null, identities: [] };
  const identities = options.accountIdentities?.length
    ? [...options.accountIdentities]
    : resolveCanonicalIdentitiesFromSnapshots(options.machine, options.runner, options.profileId);
  const label = options.profileId ?? AMBIENT_ACCOUNT_LABEL;
  markAccountExhausted({
    label: identities[0] ?? label,
    provider: options.runner,
    accountIdentities: identities,
    resetsAt,
    ...(options.home ? { home: options.home } : {}),
    now,
  });
  observation.syncCooling((_m, row) =>
    mergeIdentityCooling(row, row.cooling, {
      ...(options.home ? { home: options.home } : {}),
      now,
    }),
  );
  return { fenced: true, resetsAt, identities };
}

/** Legacy reads keep their TTL; managed observers share per-machine work without renewing it. */
export function providerAccountsSnapshot(
  params: ProviderAccountsSnapshotParams = {},
  interest?: ProviderAccountsReadInterest,
): Promise<ProviderAccountsSnapshotResult> {
  return observation.read(params, params.forceRefresh === true, interest);
}

export function forgetProviderAccountsClientInterest(clientId: string): void {
  observation.forget(clientId);
}

export function wakeProviderAccountsObservation(): Promise<void> {
  return observation.tick();
}

function startLiveQuotaWatcher(): () => void {
  const seenQuotaBySession = new Map<string, string>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Set<string>();

  const inspect = async (nodeId: string, ownerId: string) => {
    const key = `${nodeId}:${ownerId}`;
    if (inFlight.has(key)) return;
    if (nodeId !== 'local' && !getNode(nodeId)) return;
    inFlight.add(key);
    try {
      const result = (await routeNativeExecution(ownerId, Methods.NATIVE_SESSION_LIST, {
        executionNodeId: nodeId,
      })) as NativeSessionListResult;
      for (const session of result.sessions) {
        const quota = session.latestQuota;
        if (!quota?.windows.length) continue;
        if (seenQuotaBySession.get(session.id) === quota.observedAt) continue;
        seenQuotaBySession.set(session.id, quota.observedAt);
        ingestLiveQuotaUpdate({
          machine: nodeId,
          runner: session.runner,
          profileId: session.profileId,
          quota,
        });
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
    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      void inspect(nodeId, ownerId);
    }, 250);
    timer.unref?.();
    pendingTimers.set(key, timer);
  });

  return () => {
    stopChanges();
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
  };
}

/**
 * `hasInterest(machine)` is true while a reauthorized managed selector names the
 * machine or omits `machines` (all fleet machines). `changed(machine)` fires when
 * that machine's retained snapshot or source age changes, or it leaves the fleet.
 */
export function startProviderAccountsObservation(options: {
  hasInterest(machine: string): boolean;
  changed(machine: string): void;
}): () => Promise<void> {
  if (activeObservation) throw new Error('Provider account observation is already running');
  const owner = {};
  activeObservation = owner;
  hasVisibleInterest = options.hasInterest;
  notifyChanged = options.changed;
  observation.start();
  const stopLiveQuota = startLiveQuotaWatcher();
  // Ticks check due owners each minute; active observers stay 5m apart, connected nodes 15m floor.
  const timer = setInterval(() => void observation.tick(), 60_000);
  timer.unref();
  return async () => {
    if (activeObservation !== owner) return;
    clearInterval(timer);
    stopLiveQuota();
    hasVisibleInterest = () => false;
    await observation.stop();
    notifyChanged = () => {};
    if (activeObservation === owner) activeObservation = undefined;
  };
}
