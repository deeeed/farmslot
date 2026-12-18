/**
 * Native per-seat quota for fleet Setup and exact exhaustion resets.
 *
 * Each configured seat (ambient + credential accounts + native profiles) is observed
 * through the runner's own account probe under that seat's profile environment:
 * Codex reads `account/rateLimits/read` over its app-server; Claude returns the last
 * `rate_limit_event` its sessions recorded. Remote hosts use `native.account.observe`.
 * Fail-open: a seat without native quota still returns its identity row.
 */
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  exhaustedWindowResetsAt,
  type NativeAccountObservation,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import type { loadSlotVars } from '../core/config.js';
import { isLocal } from '../core/locality.js';
import { getNode } from '../fleet/machine-registry.js';

import { hostListProviderSeats, hostMarkAccountExhausted } from './provider-account-host.js';
import { AMBIENT_ACCOUNT_LABEL, type ConfiguredProviderSeat } from './provider-accounts.js';
import { observeRemoteRunnerAccount } from './remote-runner-account.js';

type SlotVars = Awaited<ReturnType<typeof loadSlotVars>>;

/** Runners whose native channel reports per-seat quota. */
export const SEAT_QUOTA_RUNNERS: readonly string[] = ['codex', 'claude'];

function runnerExecutable(vars: SlotVars, runner: string): string | undefined {
  const configured = runner === 'codex' ? vars.codexPath : vars.claudePath;
  return configured?.trim() || undefined;
}

async function observeSeat(
  vars: SlotVars,
  runner: string,
  seat: ConfiguredProviderSeat | null,
): Promise<{ observation?: NativeAccountObservation; error?: string }> {
  const account = nativeRunnerDefinitions[runner]!.account;
  if (seat && !seat.directory) return { error: 'quota unavailable: credential is not auth.json' };
  const profile = seat?.directory ? account.environment(seat.directory) : {};
  const unset = seat ? account.unset : [];
  const executable = runnerExecutable(vars, runner);
  if (isLocal(vars.host, vars.machine)) {
    const env: NodeJS.ProcessEnv = { ...process.env, ...vars.machineEnv };
    for (const name of unset) delete env[name];
    return {
      observation: await account.observe({
        cwd: '/',
        ...(executable ? { executable } : {}),
        env: { ...env, ...profile },
      }),
    };
  }
  const node = getNode(vars.machine);
  if (node?.observationCapabilities?.runnerAccounts !== 1) return { error: 'node-not-connected' };
  return observeRemoteRunnerAccount(
    node,
    runner,
    executable,
    { ...vars.machineEnv, ...profile },
    unset,
  );
}

/** One seat row: identity + native windows; the primary window fills legacy fields. */
export function seatUsage(
  label: string,
  activeLabel: string | null,
  result: { observation?: NativeAccountObservation; error?: string },
): ProviderRunnerUsageMirror {
  const observation = result.observation;
  const windows = observation?.quota?.windows ?? [];
  const primary = windows.find((window) => window.kind === 'primary') ?? windows[0];
  const error =
    result.error ??
    (observation && observation.login !== 'authenticated' && !windows.length
      ? (observation.reason ?? observation.login)
      : undefined);
  return {
    accountEmail: observation?.identity?.email ?? null,
    remainingPercent: primary?.remainingPercent ?? null,
    usedPercent: primary?.usedPercent ?? null,
    resetsAt: primary?.resetsAt ?? null,
    loginMethod: observation?.login === 'authenticated' ? observation.mode : null,
    source: observation?.quota?.source ?? null,
    windows,
    seat: { profile: label, active: label === (activeLabel ?? AMBIENT_ACCOUNT_LABEL) },
    ...(error ? { error } : {}),
  };
}

/** Every configured seat for a runner on the slot's host, ambient first. Never throws. */
export async function collectRunnerSeats(
  vars: SlotVars,
  runner: string,
  activeLabel: string | null,
): Promise<ProviderRunnerUsageMirror[]> {
  if (!SEAT_QUOTA_RUNNERS.includes(runner)) return [];
  let configured: ConfiguredProviderSeat[] = [];
  try {
    configured = await hostListProviderSeats({ vars, provider: runner });
  } catch (error) {
    // Seat listing is optional enrichment: the ambient seat still reports its quota.
    console.warn(`[runner-seats] ${vars.machine}/${runner} seat list failed: ${String(error)}`);
  }
  const seats: [string, ConfiguredProviderSeat | null][] = [
    [AMBIENT_ACCOUNT_LABEL, null],
    ...configured.map((seat): [string, ConfiguredProviderSeat] => [seat.label, seat]),
  ];
  return Promise.all(
    seats.map(async ([label, seat]) =>
      seatUsage(
        label,
        activeLabel,
        await observeSeat(vars, runner, seat).catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        })),
      ),
    ),
  );
}

/** Native quota of the active seat replaces the CodexBar mirror; CodexBar stays the fallback. */
export function preferNativeSeatQuota(
  usage: ProviderRunnerUsageMirror | null,
  seats: readonly ProviderRunnerUsageMirror[],
): ProviderRunnerUsageMirror | null {
  const active = seats.find((seat) => seat.seat?.active && seat.windows?.length);
  if (!active) return usage;
  return {
    accountEmail: usage?.accountEmail ?? active.accountEmail,
    remainingPercent: active.remainingPercent,
    usedPercent: active.usedPercent,
    resetsAt: active.resetsAt,
    loginMethod: usage?.loginMethod ?? active.loginMethod,
    source: usage?.source ?? active.source,
    windows: active.windows,
    ...(usage?.error ? { error: usage.error } : {}),
  };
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
  if (!SEAT_QUOTA_RUNNERS.includes(runner)) return null;
  try {
    const seat =
      label === AMBIENT_ACCOUNT_LABEL
        ? null
        : (await hostListProviderSeats({ vars, provider: runner })).find(
            (entry) => entry.label === label,
          );
    if (seat === undefined) return null;
    const { observation } = await observeSeat(vars, runner, seat);
    return exhaustedWindowResetsAt(observation?.quota?.windows ?? [], Date.now());
  } catch (error) {
    // An unreadable reset only loses precision: the ledger applies its fixed cooling window.
    console.warn(`[runner-seats] ${vars.machine}/${runner} reset read failed: ${String(error)}`);
    return null;
  }
}

/** Ledger an exhausted seat with its exact provider reset (fixed cooling when unreported). */
export async function markSeatExhausted(options: {
  vars: SlotVars;
  label: string;
  provider: string;
}): Promise<void> {
  const resetsAt = await exhaustedSeatResetsAt(options.vars, options.provider, options.label);
  await hostMarkAccountExhausted({ ...options, resetsAt });
}
