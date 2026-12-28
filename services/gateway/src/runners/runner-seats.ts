/**
 * Native per-seat quota for fleet Setup and exact exhaustion resets.
 *
 * Each seat (the host login plus configured accounts and native profiles) is observed through
 * the runner's own account probe, under the credential that dispatch binds for its label:
 * Codex reads `account/rateLimits/read` over its app-server; Claude returns the last
 * `rate_limit_event` its sessions recorded. Remote hosts use `native.account.observe`.
 * Fail-open: a seat without native quota still returns its identity row.
 */
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  canonicalAccountIdentity,
  exhaustedQuotaPools,
  exhaustedWindowResetsAt,
  type NativeAccountObservation,
  type ProviderRunnerUsageMirror,
  type ProviderUsageWindow,
  providerUsageWindow,
  quotaPools,
} from '@farmslot/protocol';
import { resolveRunnerPath } from '@farmslot/slot-config';

import type { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { getNode } from '../fleet/machine-registry.js';

import { hostListProviderSeats, hostMarkAccountExhausted } from './provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL, type ConfiguredProviderSeat } from './provider-accounts.js';
import { modelQuotaPool } from './quota-pools.js';
import { getRunnerDefinition, isKnownRunner } from './registry.js';
import { observeRemoteRunnerAccount } from './remote-runner-account.js';
import { getSeatIdentitiesByLabel } from './seat-identity-cache.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

/** One seat to probe. A null `configured` is the login the host uses without a binding. */
interface SeatBinding {
  label: string;
  configured: ConfiguredProviderSeat | null;
}

/** One observed seat row; `hostDefault` marks the login the host-level usage probe reads. */
export interface RunnerSeat {
  row: ProviderRunnerUsageMirror;
  hostDefault: boolean;
}

function reportsSeatQuota(runner: string): boolean {
  return (
    Object.hasOwn(nativeRunnerDefinitions, runner) &&
    nativeRunnerDefinitions[runner]!.account.reportsQuota === true
  );
}

/** Seats by dispatch label: an account configured as `ambient` replaces the implicit host login. */
async function seatBindings(vars: SlotVars, runner: string): Promise<SeatBinding[]> {
  const configured = (await hostListProviderSeats({ vars, provider: runner })).map((seat) => ({
    label: seat.label,
    configured: seat,
  }));
  return configured.some((seat) => seat.label === AMBIENT_ACCOUNT_LABEL)
    ? configured
    : [{ label: AMBIENT_ACCOUNT_LABEL, configured: null }, ...configured];
}

async function observeSeat(
  vars: SlotVars,
  runner: string,
  { configured: seat }: SeatBinding,
): Promise<{ observation?: NativeAccountObservation; error?: string }> {
  const account = nativeRunnerDefinitions[runner]!.account;
  if (seat && !seat.directory) return { error: 'quota unavailable: credential file not found' };
  const unset = seat ? account.unset : [];
  const executable = resolveRunnerPath(vars, runner).trim() || undefined;
  if (isLocal(vars.host, vars.machine)) {
    // Legacy credential-home accounts deliberately symlink auth.json for probe isolation;
    // do not run Codex native shadow-home materialization (which refuses symlinked auth.json) on them.
    const profile = seat?.directory
      ? runner === 'codex' && seat.kind === 'account'
        ? { CODEX_HOME: seat.directory }
        : account.environment(seat.directory)
      : {};
    const env: NodeJS.ProcessEnv = { ...process.env, ...vars.machineEnv };
    for (const name of unset) delete env[name];
    return {
      observation: await account.observe({
        cwd: '/',
        ...(executable ? { executable } : {}),
        env: { ...env, ...profile },
        quota: true,
      }),
    };
  }
  // Never call local `account.environment()` on remote paths (would materialize shadow dirs on gateway).
  const remoteProfile = seat?.directory
    ? runner === 'codex'
      ? { CODEX_HOME: seat.directory }
      : runner === 'claude'
        ? {
            CLAUDE_CONFIG_DIR: seat.directory,
            CLAUDE_SECURESTORAGE_CONFIG_DIR: seat.directory,
          }
        : account.environment(seat.directory)
    : {};
  const node = getNode(vars.machine);
  if (node?.observationCapabilities?.runnerAccounts !== 1) return { error: 'node-not-connected' };
  return observeRemoteRunnerAccount(
    node,
    runner,
    executable,
    { ...vars.machineEnv, ...remoteProfile },
    unset,
    true,
  );
}

/** One seat row: identity + native windows; the primary window fills legacy fields. */
export function seatUsage(
  label: string,
  activeLabel: string | null,
  result: { observation?: NativeAccountObservation; error?: string },
  seatMeta?: Pick<ConfiguredProviderSeat, 'scope' | 'failoverPriority'>,
): ProviderRunnerUsageMirror {
  const observation = result.observation;
  const windows = observation?.quota?.windows ?? [];
  const primary = windows.find((window) => window.kind === 'primary') ?? windows[0];
  const accountIdentity = observation
    ? canonicalAccountIdentity(observation.runner, {
        organizationId: observation.identity?.organizationId,
        email: observation.identity?.email,
      })
    : null;
  const error =
    result.error ??
    (observation && observation.login !== 'authenticated' && !windows.length
      ? (observation.reason ?? observation.login)
      : undefined);
  return {
    accountEmail: observation?.identity?.email ?? null,
    ...(accountIdentity ? { accountIdentity } : {}),
    ...(observation?.loginExpiresAt !== undefined
      ? { loginExpiresAt: observation.loginExpiresAt }
      : {}),
    ...(observation?.authHealth ? { authHealth: observation.authHealth } : {}),
    remainingPercent: primary?.remainingPercent ?? null,
    usedPercent: primary?.usedPercent ?? null,
    resetsAt: primary?.resetsAt ?? null,
    loginMethod: observation?.login === 'authenticated' ? observation.mode : null,
    source: observation?.quota?.source ?? null,
    windows,
    seat: {
      profile: label,
      active: label === (activeLabel ?? AMBIENT_ACCOUNT_LABEL),
      ...(seatMeta?.scope ? { scope: seatMeta.scope } : {}),
      ...(seatMeta?.failoverPriority !== undefined
        ? { failoverPriority: seatMeta.failoverPriority }
        : {}),
    },
    ...(observation?.quota ? { observedAt: observation.quota.observedAt } : {}),
    ...(error ? { error } : {}),
  };
}

/**
 * Every seat for a runner on the slot's host, host login first. Never throws.
 * Undefined means the host's seat list could not be read, so the seats are unknown.
 */
export async function collectRunnerSeats(
  vars: SlotVars,
  runner: string,
  activeLabel: string | null,
): Promise<RunnerSeat[] | undefined> {
  if (!reportsSeatQuota(runner)) return [];
  let bindings: SeatBinding[];
  try {
    bindings = await seatBindings(vars, runner);
  } catch (error) {
    // Seats are optional enrichment: the runner row keeps its host-level usage.
    console.warn(`[runner-seats] ${vars.machine}/${runner} seat list failed: ${String(error)}`);
    return undefined;
  }
  return Promise.all(
    bindings.map(async (binding) => ({
      hostDefault: binding.configured === null,
      row: seatUsage(
        binding.label,
        activeLabel,
        await observeSeat(vars, runner, binding).catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        })),
        binding.configured ?? undefined,
      ),
    })),
  );
}

function sameEmail(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** The seat the host-level probe read: the host login unless emails disagree, else a unique email. */
function seatDescribedBy(
  usage: ProviderRunnerUsageMirror,
  seats: readonly RunnerSeat[],
): RunnerSeat | undefined {
  const host = seats.find((seat) => seat.hostDefault);
  if (host && (!usage.accountEmail || !host.row.accountEmail)) return host;
  const matches = seats.filter((seat) => sameEmail(seat.row.accountEmail, usage.accountEmail));
  return (
    matches.find((seat) => seat.hostDefault) ?? (matches.length === 1 ? matches[0] : undefined)
  );
}

function mergedAuthMeta(
  primary: ProviderRunnerUsageMirror | null | undefined,
  fallback: ProviderRunnerUsageMirror | null | undefined,
): Pick<ProviderRunnerUsageMirror, 'accountIdentity' | 'loginExpiresAt' | 'authHealth'> {
  const accountIdentity = primary?.accountIdentity ?? fallback?.accountIdentity;
  const loginExpiresAt =
    primary?.loginExpiresAt !== undefined ? primary.loginExpiresAt : fallback?.loginExpiresAt;
  const authHealth = primary?.authHealth ?? fallback?.authHealth;
  return {
    ...(accountIdentity ? { accountIdentity } : {}),
    ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}),
    ...(authHealth ? { authHealth } : {}),
  };
}

/**
 * Joins the host-level probe (CodexBar) with the native seats. A live native read wins; the
 * probe's live quota fills or replaces an event sample on the seat it describes. The runner's
 * usage then takes email and quota from one seat, and stays host-level when that seat has none.
 */
export function joinSeatUsage(
  usage: ProviderRunnerUsageMirror | null,
  seats: readonly RunnerSeat[],
  now = new Date(),
): {
  usage: ProviderRunnerUsageMirror | null;
  seats: ProviderRunnerUsageMirror[];
  nativeRead: boolean;
} {
  const described = usage ? seatDescribedBy(usage, seats) : undefined;
  const rows = seats.map((seat) => {
    const native = seat.row.windows?.length ? seat.row.source : null;
    if (!usage || seat !== described || native === 'native-rpc') return seat.row;
    const single = providerUsageWindow('primary', usage);
    const windows = usage.windows?.length ? usage.windows : single ? [single] : [];
    if (!windows.length) return seat.row;
    const { error: _quotaError, ...row } = seat.row;
    return {
      ...row,
      accountEmail: row.accountEmail ?? usage.accountEmail,
      loginMethod: row.loginMethod ?? usage.loginMethod,
      remainingPercent: usage.remainingPercent,
      usedPercent: usage.usedPercent,
      resetsAt: usage.resetsAt,
      source: 'codexbar',
      windows,
      observedAt: now.toISOString(),
    };
  });
  const activeSeat = rows.find((row) => row.seat?.active);
  const active = activeSeat?.windows?.length ? activeSeat : undefined;
  if (!active) {
    const authMeta = mergedAuthMeta(usage, activeSeat);
    if (!activeSeat || !Object.keys(authMeta).length) {
      return { usage, seats: rows, nativeRead: false };
    }
    const base: ProviderRunnerUsageMirror = usage ?? {
      accountEmail: activeSeat.accountEmail,
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: activeSeat.loginMethod,
      source: activeSeat.source,
    };
    return { usage: { ...base, ...authMeta }, seats: rows, nativeRead: false };
  }
  const { seat: _seat, error: _error, ...quota } = active;
  const host = described?.row.seat?.active ? usage : null;
  return {
    usage: {
      ...quota,
      accountEmail: active.accountEmail ?? host?.accountEmail ?? null,
      ...mergedAuthMeta(active, host),
      loginMethod: host?.loginMethod ?? active.loginMethod,
      source: host?.source ?? active.source,
    },
    seats: rows,
    nativeRead: active.source === 'native-rpc',
  };
}

async function observeExhaustedSeat(
  vars: SlotVars,
  runner: string,
  label: string,
): Promise<{
  resetsAt: string | null;
  accountIdentities: string[];
  windows?: ProviderUsageWindow[];
}> {
  const keys = new Set<string>(getSeatIdentitiesByLabel(vars.machine, runner).get(label) ?? []);
  if (!reportsSeatQuota(runner)) return { resetsAt: null, accountIdentities: [...keys] };
  try {
    const binding = (await seatBindings(vars, runner)).find((seat) => seat.label === label);
    if (!binding) return { resetsAt: null, accountIdentities: [...keys] };
    const { observation } = await observeSeat(vars, runner, binding);
    const primary = observation
      ? canonicalAccountIdentity(runner, {
          organizationId: observation.identity?.organizationId,
          email: observation.identity?.email,
        })
      : null;
    if (primary) keys.add(primary);
    const byEmail = observation?.identity?.email
      ? canonicalAccountIdentity(runner, { email: observation.identity.email })
      : null;
    if (byEmail) keys.add(byEmail);
    return {
      windows: observation?.quota?.windows ?? [],
      resetsAt: exhaustedWindowResetsAt(observation?.quota?.windows ?? [], Date.now()),
      accountIdentities: [...keys],
    };
  } catch (error) {
    // An unreadable reset only loses precision: the ledger applies its fixed cooling window.
    console.warn(`[runner-seats] ${vars.machine}/${runner} reset read failed: ${String(error)}`);
    return { resetsAt: null, accountIdentities: [...keys] };
  }
}

/**
 * Exact provider reset for a seat that just hit its usage limit, read fresh from the
 * native channel. Null (→ fixed cooling) when no exhausted window reports a reset.
 */
export async function exhaustedSeatResetsAt(
  vars: SlotVars,
  runner: string,
  label: string,
): Promise<string | null> {
  return (await observeExhaustedSeat(vars, runner, label)).resetsAt;
}

/** Ledger an exhausted seat with its exact provider reset and canonical identity fences. */
export async function markSeatExhausted(options: {
  vars: SlotVars;
  label: string;
  provider: string;
  /** What the seat was running; it names the spent pool of an account that has several. */
  model?: string | null;
}): Promise<void> {
  const {
    resetsAt,
    accountIdentities,
    windows = [],
  } = await observeExhaustedSeat(options.vars, options.provider, options.label);
  const { vars, label, provider, model } = options;
  const declared = isKnownRunner(provider) ? getRunnerDefinition(provider).quotaPools : undefined;
  if (!declared) {
    await hostMarkAccountExhausted({ vars, label, provider, resetsAt, accountIdentities });
    return;
  }
  const reported = quotaPools(windows);
  const pools = reported.length ? reported : declared.map(({ group }) => group);
  const spent = exhaustedQuotaPools(windows, Date.now());
  const pool = modelQuotaPool(provider, model);
  if (pool && !spent.some(({ group }) => group === pool)) spent.push({ group: pool, resetsAt: '' });
  if (!spent.length)
    console.warn(`[runner-seats] ${vars.machine}/${provider} hit a limit of an unknown pool`);
  for (const { group, resetsAt: reopensAt } of spent)
    await hostMarkAccountExhausted({
      vars,
      label,
      provider,
      resetsAt: reopensAt || null,
      accountIdentities,
      ...(group ? { group, pools } : {}),
    });
}
