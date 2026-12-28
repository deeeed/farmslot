/**
 * Provider subscription snapshot for fleet UI — per machine × runner.
 * Built via {@link getHostRunnerSubscriptions} on {@link RunnerStatusProvider}.
 */

import {
  canonicalAccountIdentity,
  exhaustedQuotaPools,
  type NativeSeatQuota,
  type ProviderAccountsSnapshotParams,
  type ProviderAccountsSnapshotResult,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerCoolingEntry,
  type ProviderRunnerUsageMirror,
  type ProviderUsageWindow,
  quotaPools,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/exec.js';
import { getNode } from '../fleet/machine-registry.js';
import { loadFleetStatus } from '../fleet/state.js';
import {
  ProviderAccountObservation,
  type ProviderAccountsReadInterest,
  type ProviderSeatRunnerSample,
  type ProviderSeatSample,
} from '../resources/provider-account-observation.js';
import { withAccountRefs } from '../runners/account-refs.js';
import { hostListEligibleLabels } from '../runners/provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import { collectRunnerSeats, joinSeatUsage } from '../runners/runner-seats.js';
import { recordMachineSeatIdentities } from '../runners/seat-identity-cache.js';
import {
  FLEET_SUBSCRIPTION_RUNNERS,
  getHostRunnerSubscriptions,
  type RunnerActiveSubscription,
} from '../runners/status-provider.js';
import {
  activeExhaustionByPool,
  loadExhaustionLedger,
  markAccountExhausted,
} from '../runners/usage-exhaustion-ledger.js';
import { flushAccountAttribution, noteNativeAccountUsage } from '../runs/account-attribution.js';

import { startLiveQuotaWatcher } from './provider-accounts-live-quota.js';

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

/** Fence each spent pool until its own reset, so the account keeps serving its other pools. */
function fenceSpentPools(options: {
  runner: string;
  label: string;
  identities: readonly string[];
  windows: readonly ProviderUsageWindow[];
  nowMs: number;
  home?: string;
}): void {
  const { runner, label, identities, windows, nowMs, home } = options;
  const pools = quotaPools(windows);
  for (const { group, resetsAt } of exhaustedQuotaPools(windows, nowMs))
    markAccountExhausted({
      label: identities[0] ?? label,
      provider: runner,
      accountIdentities: identities,
      ...(group ? { group, pools } : {}),
      resetsAt,
      ...(home ? { home } : {}),
      now: () => nowMs,
    });
}

function recordExhaustedMirror(
  runner: string,
  label: string,
  mirror: ProviderRunnerUsageMirror | null | undefined,
  nowMs: number,
  home?: string,
): 'written' | 'none' | 'failed' {
  const windows = mirror?.windows ?? [];
  if (!exhaustedQuotaPools(windows, nowMs).length) return 'none';
  const accountIdentities = canonicalKeysForUsage(runner, mirror);
  if (!accountIdentities.length && label === AMBIENT_ACCOUNT_LABEL && runner !== 'codex') {
    return 'none';
  }
  try {
    fenceSpentPools({ runner, label, identities: accountIdentities, windows, nowMs, home });
    return 'written';
  } catch (err) {
    // Optional exhaustion-ledger write: preserve fresh identity/quota and mark cooling as failed.
    console.warn(
      `[providerAccounts.snapshot] exhaustion ledger write failed: ${(err as Error).message}`,
    );
    return 'failed';
  }
}

function mergeIdentityCoolingWithStatus(
  row: Pick<ProviderRunnerAccountStatus, 'runner' | 'activeLabel' | 'usage' | 'seats'>,
  localCooling: readonly ProviderRunnerCoolingEntry[] = [],
  options: { home?: string; now?: () => number } = {},
): { entries: ProviderRunnerCoolingEntry[]; failed: boolean } {
  const slot = (label: string, group?: string) => `${label}|${group ?? ''}`;
  const byLabel = new Map<string, ProviderRunnerCoolingEntry>();
  for (const entry of localCooling) byLabel.set(slot(entry.label, entry.group), entry);
  try {
    const ledger = loadExhaustionLedger(options.home, { strict: true });
    const now = options.now ?? Date.now;
    const check = (label: string, keys: readonly string[]) => {
      if (!keys.length) return;
      for (const [group, hit] of activeExhaustionByPool(keys, {
        provider: row.runner,
        ledger,
        now,
      })) {
        const existing = byLabel.get(slot(label, group));
        if (existing?.expiresAt && existing.expiresAt >= hit.expiresAt) continue;
        byLabel.set(slot(label, group), {
          label,
          ...(group ? { group } : {}),
          tier: hit.tier,
          expiresAt: hit.expiresAt,
        });
      }
    };
    const hostKeys = canonicalKeysForUsage(row.runner, row.usage);
    check(row.activeLabel ?? AMBIENT_ACCOUNT_LABEL, hostKeys);
    for (const seat of row.seats ?? []) {
      if (!seat.seat) continue;
      const seatKeys = canonicalKeysForUsage(row.runner, seat);
      check(seat.seat.profile, seatKeys);
    }
    return { entries: [...byLabel.values()], failed: false };
  } catch (err) {
    // Optional enrichment: keep local host cooling and report cooling failed so retained fences survive.
    console.warn(
      `[providerAccounts.snapshot] identity cooling read failed: ${(err as Error).message}`,
    );
    return { entries: [...byLabel.values()], failed: true };
  }
}

/** Merge local host cooling with gateway canonical-identity exhaustion fences for any runner. */
export function mergeIdentityCooling(
  row: Pick<ProviderRunnerAccountStatus, 'runner' | 'activeLabel' | 'usage' | 'seats'>,
  localCooling: readonly ProviderRunnerCoolingEntry[] = [],
  options: { home?: string; now?: () => number } = {},
): ProviderRunnerCoolingEntry[] {
  return mergeIdentityCoolingWithStatus(row, localCooling, options).entries;
}

async function coolingForCodex(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<{ entries: ProviderRunnerCoolingEntry[] } | { failed: true }> {
  try {
    if (isLocal(vars.host, vars.machine)) {
      const ledger = loadExhaustionLedger(undefined, { strict: true });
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
    let coolingWriteFailed = false;
    const hostWrite = recordExhaustedMirror(
      sub.runner,
      sub.accountLabel ?? AMBIENT_ACCOUNT_LABEL,
      joined.usage,
      nowMs,
    );
    if (hostWrite === 'written') recordedFleetFence = true;
    else if (hostWrite === 'failed') coolingWriteFailed = true;
    for (const seat of joined.seats) {
      const seatWrite = recordExhaustedMirror(
        sub.runner,
        seat.seat?.profile ?? AMBIENT_ACCOUNT_LABEL,
        seat,
        nowMs,
      );
      if (seatWrite === 'written') recordedFleetFence = true;
      else if (seatWrite === 'failed') coolingWriteFailed = true;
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
    const mergedCooling = mergeIdentityCoolingWithStatus(baseRow, localCodexEntries, {
      now: () => nowMs,
    });
    const coolingFailed =
      coolingWriteFailed ||
      mergedCooling.failed ||
      (sub.runner === 'codex' && !('entries' in cooling));
    return {
      row: {
        ...baseRow,
        ...(mergedCooling.entries.length ? { cooling: mergedCooling.entries } : {}),
      },
      ...sub.outcome,
      // A live native read is the active seat's quota; a failed host-level probe is then moot.
      ...(joined.nativeRead ? { quota: 'observed' as const } : {}),
      ...(seats ? {} : { seats: 'failed' as const }),
      ...(sub.runner === 'codex' || coolingFailed
        ? { cooling: coolingFailed ? ('failed' as const) : ('observed' as const) }
        : {}),
    };
  });
  recordMachineSeatIdentities(
    machine,
    runners.map((entry) => entry.row),
  );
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
  const namedProfile = Boolean(profileId && profileId !== AMBIENT_ACCOUNT_LABEL);
  const label = profileId ?? AMBIENT_ACCOUNT_LABEL;
  const seat = row.seats?.find((entry) => entry.seat?.profile === label);
  const keys = canonicalKeysForUsage(runner, seat);
  if (keys.length) return keys;
  // Never fall back to the host default account when a named profile could not be matched.
  return namedProfile ? [] : canonicalKeysForUsage(runner, row.usage);
}

/**
 * Ingest a live quota update emitted by a running native session (e.g. Claude `rate_limit_event`).
 * Requires a confirmed canonical account identity before writing to the gateway exhaustion ledger
 * so an unresolved or named profile never fences an unrelated seat.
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
  const { windows } = options.quota;
  const spent = exhaustedQuotaPools(windows, nowMs);
  const resetsAt =
    spent
      .map((pool) => pool.resetsAt)
      .sort()
      .at(-1) ?? null;
  if (!resetsAt) return { fenced: false, resetsAt: null, identities: [] };
  const identities = options.accountIdentities?.length
    ? [...options.accountIdentities]
    : resolveCanonicalIdentitiesFromSnapshots(options.machine, options.runner, options.profileId);
  if (!identities.length) return { fenced: false, resetsAt, identities: [] };
  fenceSpentPools({
    runner: options.runner,
    label: identities[0]!,
    identities,
    windows,
    nowMs,
    home: options.home,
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
  return observation.read(params, params.forceRefresh === true, interest).then(withAccountRefs);
}

export function forgetProviderAccountsClientInterest(clientId: string): void {
  observation.forget(clientId);
}

export function wakeProviderAccountsObservation(): Promise<void> {
  return observation.tick();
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
  const stopLiveQuota = startLiveQuotaWatcher(
    (input) => ingestLiveQuotaUpdate(input),
    (node, session) => {
      noteNativeAccountUsage(node, session).catch((error: unknown) => {
        // Unnamed usage stays unattributed; the session itself is unaffected.
        console.warn(`[analytics] account attribution failed: ${String(error)}`);
      });
    },
  );
  // Ticks check due owners each minute; active observers stay 5m apart, connected nodes 15m floor.
  const timer = setInterval(() => void observation.tick(), 60_000);
  timer.unref();
  return async () => {
    if (activeObservation !== owner) return;
    clearInterval(timer);
    stopLiveQuota();
    hasVisibleInterest = () => false;
    await observation.stop();
    await flushAccountAttribution();
    notifyChanged = () => {};
    if (activeObservation === owner) activeObservation = undefined;
  };
}
