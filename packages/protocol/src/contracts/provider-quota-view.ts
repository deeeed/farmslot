/**
 * Pure view model for subscription quota windows, shared by Command Center, Companion
 * and `farmslot quota`: compact reset countdowns, window labels, and one row per seat.
 */
import type {
  ProviderAccountsSnapshot,
  ProviderRunnerAccountStatus,
  ProviderRunnerUsageMirror,
} from './provider-accounts.js';
import { type ProviderUsageWindow, providerUsageWindow } from './provider-usage-windows.js';

export interface SeatQuotaWindowModel {
  kind: ProviderUsageWindow['kind'];
  /** Window length ("5h", "7d"), else its kind. */
  label: string;
  /** Quota pool for multi-pool accounts (Antigravity Gemini vs Claude/GPT); null otherwise. */
  group: string | null;
  /** 0–100 remaining, or null when the provider reports no percentage. */
  remaining: number | null;
  /** Live countdown to the provider reset ("3h 12m"), or null when unreported. */
  resetIn: string | null;
  /** Exact provider ISO reset, or null when unreported. */
  resetsAt: string | null;
}

export interface SeatQuotaRowModel {
  profile: string;
  email: string | null;
  state: 'active' | 'cooling' | 'idle';
  /** Countdown to the cooling expiry while the seat cools. */
  coolingFor: string | null;
  windows: SeatQuotaWindowModel[];
  /** Age of the quota sample ("3h") once it is older than one refresh; null while current. */
  sampleAge: string | null;
  error: string | null;
}

/** One quota row across the fleet: a seat of one runner on one machine. */
export interface ProviderQuotaRowModel extends SeatQuotaRowModel {
  machine: string;
  runner: string;
}

/** Compact countdown: "2d 4h", "3h 12m", "12m", "<1m"; "now" once passed; null when absent. */
export function formatResetCountdown(iso: string | null | undefined, nowMs: number): string | null {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  return at <= nowMs ? 'now' : duration(at - nowMs);
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '<1m';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return mins ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

/** Window label from its length (5h / 7d), else its kind. */
export function windowLabel(window: Pick<ProviderUsageWindow, 'kind' | 'windowMinutes'>): string {
  const minutes = window.windowMinutes;
  if (!minutes) return window.kind;
  if (minutes < 60) return `${minutes}m`;
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : `${Math.round(minutes / 60)}h`;
}

/** Bar/text tone shared by every surface: >50% ok, >15% warn, else fail; unknown without a %. */
export function quotaTone(remaining: number | null): 'ok' | 'warn' | 'fail' | 'unknown' {
  if (remaining === null) return 'unknown';
  return remaining > 50 ? 'ok' : remaining > 15 ? 'warn' : 'fail';
}

/** Window label with its quota pool, e.g. "Gemini Models 7d". */
export function quotaWindowTitle(window: Pick<SeatQuotaWindowModel, 'label' | 'group'>): string {
  return window.group ? `${window.group} ${window.label}` : window.label;
}

/** Seats are sampled every 5 minutes; anything older was retained or came from a past session. */
const CURRENT_SAMPLE_MS = 10 * 60_000;

function sampleAge(observedAt: string | undefined, nowMs: number): string | null {
  const age = observedAt ? nowMs - Date.parse(observedAt) : 0;
  return age > CURRENT_SAMPLE_MS ? duration(age) : null;
}

/** Display windows; once a window resets, its retained percentage no longer describes it. */
export function quotaWindowModels(
  windows: readonly ProviderUsageWindow[],
  nowMs: number,
): SeatQuotaWindowModel[] {
  return windows.map((window) => {
    const resetIn = formatResetCountdown(window.resetsAt, nowMs);
    const remaining = resetIn === 'now' ? null : window.remainingPercent;
    return {
      kind: window.kind,
      label: windowLabel(window),
      group: window.group ?? null,
      remaining: remaining === null ? null : Math.round(remaining),
      resetIn,
      resetsAt: window.resetsAt,
    };
  });
}

/** Host-level "% left" when no seat row already shows that quota; null otherwise. */
export function hostQuotaNote(
  runner: Pick<ProviderRunnerAccountStatus, 'seats' | 'usage'>,
): string | null {
  const usage = runner.usage;
  if (usage?.remainingPercent == null) return null;
  const shown = runner.seats?.some(
    (seat) =>
      seat.windows?.length &&
      (seat.seat?.active || (seat.accountEmail && seat.accountEmail === usage.accountEmail)),
  );
  if (shown) return null;
  const owner = runner.seats?.length && usage.accountEmail ? ` for ${usage.accountEmail}` : '';
  return `${Math.round(usage.remainingPercent)}% left${owner}`;
}

/** One row per configured seat; cooling comes from the host ledger, not the quota sample. */
export function seatQuotaRows(
  runner: Pick<ProviderRunnerAccountStatus, 'seats' | 'cooling'>,
  nowMs: number,
): SeatQuotaRowModel[] {
  return (runner.seats ?? []).flatMap((seat) => {
    if (!seat.seat) return [];
    const profile = seat.seat.profile;
    const cooling = runner.cooling?.find(
      (entry) =>
        entry.label === profile && (!entry.expiresAt || Date.parse(entry.expiresAt) > nowMs),
    );
    return [
      {
        profile,
        email: seat.accountEmail,
        state: cooling ? 'cooling' : seat.seat.active ? 'active' : 'idle',
        coolingFor: cooling ? formatResetCountdown(cooling.expiresAt, nowMs) : null,
        windows: quotaWindowModels(seat.windows ?? [], nowMs),
        sampleAge: seat.windows?.length ? sampleAge(seat.observedAt, nowMs) : null,
        error: seat.error ?? null,
      },
    ];
  });
}

/** Host-level windows, or the single legacy percentage when the probe reports no windows. */
function hostWindows(usage: ProviderRunnerUsageMirror): ProviderUsageWindow[] {
  if (usage.windows?.length) return usage.windows;
  const single = providerUsageWindow('primary', usage);
  return single ? [single] : [];
}

/**
 * Seat rows for one runner; a runner without seat rows yields one host-login row when it has
 * an account or quota. Runners with neither (not installed, unsupported) yield nothing.
 */
export function runnerQuotaRows(
  runner: ProviderRunnerAccountStatus,
  nowMs: number,
): SeatQuotaRowModel[] {
  const seats = seatQuotaRows(runner, nowMs);
  if (seats.length) return seats;
  const usage = runner.usage;
  const windows = usage ? hostWindows(usage) : [];
  const hasAccount = runner.status === 'bound' || runner.status === 'ambient';
  if (!windows.length && !hasAccount) return [];
  return [
    {
      profile: runner.activeLabel ?? 'ambient',
      email: usage?.accountEmail ?? null,
      state: 'active',
      coolingFor: null,
      windows: quotaWindowModels(windows, nowMs),
      sampleAge: windows.length ? sampleAge(usage?.observedAt, nowMs) : null,
      error: usage?.error ?? runner.error ?? null,
    },
  ];
}

/** Every machine × runner × seat with quota or an account, machine then runner order. */
export function providerQuotaRows(
  snapshot: Pick<ProviderAccountsSnapshot, 'machines'>,
  nowMs: number,
): ProviderQuotaRowModel[] {
  return [...snapshot.machines]
    .sort((a, b) => a.machine.localeCompare(b.machine))
    .flatMap((machine) =>
      machine.runners.flatMap((runner) =>
        runnerQuotaRows(runner, nowMs).map((row) => ({
          machine: machine.machine,
          runner: runner.runner,
          ...row,
        })),
      ),
    );
}

/** The window with the least left: the limit an operator hits first. */
export function tightestQuotaWindow(
  windows: readonly SeatQuotaWindowModel[],
): SeatQuotaWindowModel | null {
  let tightest: SeatQuotaWindowModel | null = null;
  for (const window of windows) {
    if (window.remaining !== null && window.remaining < (tightest?.remaining ?? Infinity))
      tightest = window;
  }
  return tightest;
}
