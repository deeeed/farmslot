/**
 * Operator provider subscription accounts for fleet UI.
 * Bind labels are farmslot-owned; identity/usage is mirrored from CodexBar (fail-open).
 * Tokens and credential paths are never included.
 */

import { canonicalResourceJson, type ResourceKey } from '../client-cache/keys.js';
import { isNativeProfileScope, type NativeAccountAuthHealth } from '../rpc/native-profile.js';
import { Methods } from '../rpc/registry.js';
import type { UpstreamObservation } from '../rpc/resource-observers.js';

import {
  type AccountResetCredits,
  accountResetCredits,
  type ProviderSeatIdentity,
  type ProviderUsageWindow,
  providerUsageWindows,
} from './provider-usage-windows.js';

export type ProviderRunnerAccountStatusKind =
  | 'bound'
  | 'ambient'
  | 'unsupported'
  | 'unknown'
  | 'error';

export interface ProviderRunnerCoolingEntry {
  label: string;
  /** The one quota pool that cools; absent when the whole account does. */
  group?: string;
  tier?: string;
  expiresAt?: string;
}

/** One credential entry; readiness does not establish billing or quota. */
export interface RunnerProviderAccount {
  id: string;
  provider: string;
  label?: string;
  email?: string;
  status: 'configured' | 'ready' | 'not_ready' | 'invalid' | 'unknown';
  authType: 'oauth' | 'api_key' | 'unknown';
  source: 'native-status' | 'credential-store';
}

export interface RunnerAccountInspection {
  command: string;
  description: string;
}

export interface RunnerAccountInventory {
  status: 'available' | 'unavailable' | 'unsupported';
  /** Host default configuration only; not the account used by every active run. */
  scope: 'host-default';
  accounts: RunnerProviderAccount[];
  /** Copy-only command prepared by the runner adapter; never contains credentials. */
  inspection?: RunnerAccountInspection;
  error?: string;
}

/** Live identity/quota mirrored from CodexBar or native probes on the execution host. */
export interface ProviderRunnerUsageMirror {
  /** Account email from CodexBar or native status when available (not persisted on RunMetrics). */
  accountEmail: string | null;
  /** Canonical account identity (`<runner>:<orgId|email>`) when reported, for fleet fencing and dedup. */
  accountIdentity?: string | null;
  /**
   * Opaque gateway-keyed reference to this account, safe in URLs and analytics. A login whose
   * account the host does not report has a reference of its own. Older gateways omit it.
   */
  accountRef?: string;
  /** References of the same account under its other identities (email next to organization). */
  accountRefAliases?: string[];
  /** ISO timestamp when the runner's login expires, when reported. */
  loginExpiresAt?: string | null;
  /** Derived auth health (`ok`, `expiring_soon`, `expired`, `signed_out`). */
  authHealth?: NativeAccountAuthHealth;
  /** 0–100 remaining on the primary usage window when known. */
  remainingPercent: number | null;
  /** 0–100 used when remaining is not directly reported. */
  usedPercent: number | null;
  resetsAt: string | null;
  loginMethod: string | null;
  /** CodexBar source tag (oauth, web, cli, …). */
  source: string | null;
  /** Primary/secondary windows with exact resets. Older gateways omit it. */
  windows?: ProviderUsageWindow[];
  /** Configured seat this row describes. Older gateways omit it. */
  seat?: ProviderSeatIdentity;
  /** When this quota was sampled; event-sourced quota can be older than the row. */
  observedAt?: string;
  /** Banked limit resets; absent when the provider reports none for this account. */
  resetCredits?: AccountResetCredits;
  /** Fail-open probe error; row still returns without blocking UI. */
  error?: string;
}

/** Source age of each independently retained part of one runner row. */
export interface ProviderRunnerObservations {
  identity: UpstreamObservation;
  quota: UpstreamObservation;
  /** Host cooling ledger, only for runners with account failover. */
  cooling?: UpstreamObservation;
}

export const RUNNER_RESET_SUPPORT = ['ready', 'node-outdated'] as const;
export type RunnerResetSupport = (typeof RUNNER_RESET_SUPPORT)[number];

/** One runner's connected subscription on a machine. */
export interface ProviderRunnerAccountStatus {
  runner: string;
  /** Provider-aware, read-only inventory. Older gateways may omit it. */
  inventory?: RunnerAccountInventory;
  status: ProviderRunnerAccountStatusKind;
  /** Operator-local account label, or null when ambient/unsupported. */
  activeLabel: string | null;
  /** How the label was chosen: active-profile | slot-binding | ambient | … */
  source?: string | null;
  /** Labels currently cooling on this host (session/extended). */
  cooling?: ProviderRunnerCoolingEntry[];
  /** CodexBar mirror — email + quota for the node-active seat. */
  usage?: ProviderRunnerUsageMirror | null;
  /** One usage row per configured profile seat (native per-seat quota). */
  seats?: ProviderRunnerUsageMirror[];
  /**
   * Whether this host can spend a banked reset for the runner: `node-outdated` needs a newer node.
   * Absent when the runner has no such operation, so clients offer no control.
   */
  resetSupport?: RunnerResetSupport;
  error?: string;
  /** Older gateways omit it. */
  observations?: ProviderRunnerObservations;
}

export interface MachineProviderAccountsSnapshot {
  machine: string;
  runners: ProviderRunnerAccountStatus[];
  checkedAt: string;
  /** False when the host could not be probed (remote offline, etc.). */
  reachable?: boolean;
  /** Ready only when every component is; otherwise its oldest known success. */
  observation?: UpstreamObservation;
}

export interface ProviderAccountsSnapshot {
  machines: MachineProviderAccountsSnapshot[];
  checkedAt: string;
  /** Conservative over the selected machines. */
  observation?: UpstreamObservation;
}

const MAX_STORED_MACHINES = 256;
const MAX_STORED_ENTRIES = 64;
const MAX_OBSERVED_MACHINES = 64;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,125}$/;
const ACCOUNT_IDENTITY = /^[a-z0-9][a-z0-9._-]{0,31}:[^\s\p{Cc}]{1,255}$/u;
/** What a gateway issues as `accountRef`: never an email. */
export const ACCOUNT_REF_PATTERN = /^acct_[a-f0-9]{24}$/;
const AUTH_HEALTH_VALUES = ['ok', 'expiring_soon', 'expired', 'signed_out'] as const;

/**
 * Canonical account key for fleet deduplication and exhaustion fencing:
 * `<provider>:<accountId>/<email>`, else `<provider>:<orgId|email>`. Members of one `accountId` have
 * their own quota and resets, so it never names an account without the member.
 */
export function canonicalAccountIdentity(
  provider: string,
  identity: { accountId?: string | null; organizationId?: string | null; email?: string | null },
): string | null {
  const normProvider = provider.trim().toLowerCase();
  if (!normProvider) return null;
  const workspace = identity.accountId?.trim().toLowerCase();
  const member = identity.email?.trim().toLowerCase();
  if (workspace && member) return `${normProvider}:${workspace}/${member}`;
  const org = identity.organizationId?.trim().toLowerCase();
  if (org) return `${normProvider}:${org}`;
  const email = identity.email?.trim().toLowerCase();
  if (email) return `${normProvider}:${email}`;
  return null;
}

/** All canonical keys for an account (org-keyed primary plus email-keyed alias when both exist). */
export function canonicalAccountIdentities(
  provider: string,
  identity: { organizationId?: string | null; email?: string | null },
): string[] {
  const normProvider = provider.trim().toLowerCase();
  if (!normProvider) return [];
  const keys: string[] = [];
  const org = identity.organizationId?.trim().toLowerCase();
  const email = identity.email?.trim().toLowerCase();
  if (org) keys.push(`${normProvider}:${org}`);
  if (email && email !== org) keys.push(`${normProvider}:${email}`);
  return keys;
}

/**
 * Observer identity: never a forced probe; machines sorted and deduped. Empty and
 * omitted `machines` both select every fleet machine.
 */
export function providerAccountsObservationParams(params: unknown): { machines?: string[] } {
  if (params == null) return {};
  if (typeof params !== 'object' || Array.isArray(params))
    throw new Error('Provider account observations require an object');
  const record = params as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !['machines', 'forceRefresh'].includes(key)) ||
    (record.forceRefresh !== undefined && record.forceRefresh !== false)
  )
    throw new Error(
      'Provider account observations cannot force a probe or supply unregistered selectors',
    );
  const machines = record.machines;
  if (machines === undefined) return {};
  if (
    !Array.isArray(machines) ||
    machines.length > MAX_OBSERVED_MACHINES ||
    machines.some((machine) => typeof machine !== 'string' || !IDENTIFIER.test(machine))
  )
    throw new Error('Provider account observations require valid machine identifiers');
  return machines.length ? { machines: [...new Set(machines as string[])].sort() } : {};
}

function providerAccountsKey(machines?: string[]): ResourceKey {
  return {
    family: 'upstream',
    integration: 'providers',
    queryId: `${Methods.PROVIDER_ACCOUNTS_SNAPSHOT}:${canonicalResourceJson(machines ? { machines } : {})}`,
  };
}

/**
 * One key per named machine (its single-machine collector id); the all-machines
 * identity also follows fleet topology. Imperative force flags do not change keys.
 */
export function providerAccountsDependencies(params: unknown): ResourceKey[] {
  const machines =
    params && typeof params === 'object' ? Reflect.get(params, 'machines') : undefined;
  const normalized = providerAccountsObservationParams(machines === undefined ? {} : { machines });
  return normalized.machines
    ? normalized.machines.map((machine) => providerAccountsKey([machine]))
    : [providerAccountsKey(), { family: 'slots', scope: 'farm' }];
}

/** Keys the gateway advances when one machine's retained snapshot changes. */
export function providerAccountsChangedKeys(machine: string): ResourceKey[] {
  return [providerAccountsKey([machine]), providerAccountsKey()];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 && !/^\s*$|\p{Cc}/u.test(value)
    ? value
    : undefined;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function percent(value: unknown): number | null {
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : null;
}

function accountRef(value: unknown): string | undefined {
  return typeof value === 'string' && ACCOUNT_REF_PATTERN.test(value) ? value : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((item) => item === value);
}

function list<T>(value: unknown, item: (value: unknown) => T | undefined): T[] {
  return Array.isArray(value)
    ? value
        .slice(0, MAX_STORED_ENTRIES)
        .map(item)
        .filter((entry): entry is T => entry !== undefined)
    : [];
}

function storedObservation(value: unknown): UpstreamObservation | undefined {
  const observation = record(value);
  const status = oneOf(observation?.status, ['ready', 'stale', 'error'] as const);
  if (!observation || !status) return undefined;
  const observedAt = observation.observedAt;
  const error = record(observation.error);
  const code = identifier(error?.code);
  const message = label(error?.message);
  return {
    status,
    ...(typeof observedAt === 'number' && Number.isFinite(observedAt) && observedAt > 0
      ? { observedAt }
      : {}),
    ...(code && message ? { error: { code, message } } : {}),
  };
}

function storedAccount(value: unknown): RunnerProviderAccount | undefined {
  const account = record(value);
  const id = label(account?.id);
  const provider = identifier(account?.provider);
  if (!account || !id || !provider) return undefined;
  const accountLabel = label(account.label);
  const email = typeof account.email === 'string' && EMAIL.test(account.email);
  return {
    id,
    provider,
    ...(accountLabel ? { label: accountLabel } : {}),
    ...(email ? { email: account.email as string } : {}),
    status:
      oneOf(account.status, ['configured', 'ready', 'not_ready', 'invalid', 'unknown'] as const) ??
      'unknown',
    authType: oneOf(account.authType, ['oauth', 'api_key', 'unknown'] as const) ?? 'unknown',
    source:
      oneOf(account.source, ['native-status', 'credential-store'] as const) ?? 'native-status',
  };
}

function storedUsage(value: unknown): ProviderRunnerUsageMirror | undefined {
  const usage = record(value);
  if (!usage) return undefined;
  const email = typeof usage.accountEmail === 'string' && EMAIL.test(usage.accountEmail);
  const accountIdentity =
    typeof usage.accountIdentity === 'string' && ACCOUNT_IDENTITY.test(usage.accountIdentity)
      ? usage.accountIdentity
      : undefined;
  const loginExpiresAt = usage.loginExpiresAt === null ? null : timestamp(usage.loginExpiresAt);
  const authHealth = oneOf(usage.authHealth, AUTH_HEALTH_VALUES);
  const windows = providerUsageWindows(usage.windows);
  const seat = record(usage.seat);
  const profile = label(seat?.profile);
  const seatScope = isNativeProfileScope(seat?.scope) ? seat.scope : undefined;
  const seatPriority =
    typeof seat?.failoverPriority === 'number' && Number.isFinite(seat.failoverPriority)
      ? seat.failoverPriority
      : undefined;
  const observedAt = timestamp(usage.observedAt);
  const resetCredits = accountResetCredits(usage.resetCredits);
  const ref = accountRef(usage.accountRef);
  const aliases = list(usage.accountRefAliases, accountRef);
  return {
    accountEmail: email ? (usage.accountEmail as string) : null,
    ...(accountIdentity ? { accountIdentity } : {}),
    ...(ref ? { accountRef: ref } : {}),
    ...(aliases.length ? { accountRefAliases: aliases } : {}),
    ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
    ...(authHealth ? { authHealth } : {}),
    remainingPercent: percent(usage.remainingPercent),
    usedPercent: percent(usage.usedPercent),
    resetsAt: timestamp(usage.resetsAt) ?? null,
    loginMethod: label(usage.loginMethod) ?? null,
    source: identifier(usage.source) ?? null,
    ...(windows.length ? { windows } : {}),
    ...(profile
      ? {
          seat: {
            profile,
            active: seat?.active === true,
            ...(seatScope ? { scope: seatScope } : {}),
            ...(seatPriority !== undefined ? { failoverPriority: seatPriority } : {}),
          },
        }
      : {}),
    ...(observedAt ? { observedAt } : {}),
    ...(resetCredits ? { resetCredits } : {}),
  };
}

function storedRunner(value: unknown): ProviderRunnerAccountStatus | undefined {
  const row = record(value);
  const runner = identifier(row?.runner);
  if (!row || !runner) return undefined;
  const inventory = record(row.inventory);
  const inventoryStatus = oneOf(inventory?.status, [
    'available',
    'unavailable',
    'unsupported',
  ] as const);
  const observations = record(row.observations);
  const identity = storedObservation(observations?.identity);
  const quota = storedObservation(observations?.quota);
  const cooling = storedObservation(observations?.cooling);
  const source = identifier(row.source);
  const resetSupport = oneOf(row.resetSupport, RUNNER_RESET_SUPPORT);
  const seats = list(row.seats, (value) => {
    const seat = storedUsage(value);
    return seat?.seat ? seat : undefined;
  });
  const entries = list(row.cooling, (value) => {
    const entry = record(value);
    const entryLabel = label(entry?.label);
    if (!entry || !entryLabel) return undefined;
    const tier = identifier(entry.tier);
    const expiresAt = timestamp(entry.expiresAt);
    const group = label(entry.group);
    return {
      label: entryLabel,
      ...(group ? { group } : {}),
      ...(tier ? { tier } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    };
  });
  // Inspection commands, credential paths and raw probe errors stay live-only.
  return {
    runner,
    ...(inventoryStatus
      ? {
          inventory: {
            status: inventoryStatus,
            scope: 'host-default' as const,
            accounts: list(inventory?.accounts, storedAccount),
          },
        }
      : {}),
    status:
      oneOf(row.status, ['bound', 'ambient', 'unsupported', 'unknown', 'error'] as const) ??
      'unknown',
    activeLabel: label(row.activeLabel) ?? null,
    ...(source ? { source } : {}),
    ...(entries.length ? { cooling: entries } : {}),
    usage: storedUsage(row.usage) ?? null,
    ...(seats.length ? { seats } : {}),
    ...(resetSupport ? { resetSupport } : {}),
    ...(identity && quota
      ? { observations: { identity, quota, ...(cooling ? { cooling } : {}) } }
      : {}),
  };
}

/** Durable projection: explicit identifiers, bounded identity, enums, numbers and source ages. */
export function providerAccountsStoredData(data: unknown): ProviderAccountsSnapshot {
  const snapshot = record(data);
  const observation = storedObservation(snapshot?.observation);
  return {
    machines: (Array.isArray(snapshot?.machines) ? snapshot.machines : [])
      .slice(0, MAX_STORED_MACHINES)
      .flatMap((value): MachineProviderAccountsSnapshot[] => {
        const row = record(value);
        const machine = identifier(row?.machine);
        if (!row || !machine) return [];
        const machineObservation = storedObservation(row.observation);
        return [
          {
            machine,
            runners: list(row.runners, storedRunner),
            checkedAt: timestamp(row.checkedAt) ?? '',
            ...(typeof row.reachable === 'boolean' ? { reachable: row.reachable } : {}),
            ...(machineObservation ? { observation: machineObservation } : {}),
          },
        ];
      }),
    checkedAt: timestamp(snapshot?.checkedAt) ?? '',
    ...(observation ? { observation } : {}),
  };
}
