import type { ProviderRunnerAccountStatus, ProviderUsageWindow } from '@farmslot/protocol';

export interface SeatQuotaWindowModel {
  kind: ProviderUsageWindow['kind'];
  label: string;
  /** 0–100 remaining, or null when the provider reports no percentage. */
  remaining: number | null;
  /** Live countdown to the provider reset ("3h 12m"), or null when unreported. */
  resetIn: string | null;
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

/** Seats are sampled every 5 minutes; anything older was retained or came from a past session. */
const CURRENT_SAMPLE_MS = 10 * 60_000;

function sampleAge(observedAt: string | undefined, nowMs: number): string | null {
  const age = observedAt ? nowMs - Date.parse(observedAt) : 0;
  return age > CURRENT_SAMPLE_MS ? duration(age) : null;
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
        windows: (seat.windows ?? []).map((window) => {
          const resetIn = formatResetCountdown(window.resetsAt, nowMs);
          // Once a window resets, its retained percentage no longer describes it.
          const remaining = resetIn === 'now' ? null : window.remainingPercent;
          return {
            kind: window.kind,
            label: windowLabel(window),
            remaining: remaining === null ? null : Math.round(remaining),
            resetIn,
          };
        }),
        sampleAge: seat.windows?.length ? sampleAge(seat.observedAt, nowMs) : null,
        error: seat.error ?? null,
      },
    ];
  });
}
