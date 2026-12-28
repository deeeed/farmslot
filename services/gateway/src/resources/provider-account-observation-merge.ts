import type {
  ProviderRunnerAccountStatus,
  ProviderRunnerCoolingEntry,
  ProviderRunnerUsageMirror,
  UpstreamObservation,
} from '@farmslot/protocol';

import { AMBIENT_ACCOUNT_LABEL } from '../runners/provider-accounts.js';
import type { RunnerComponentOutcome } from '../runners/status-provider.js';

export interface ProviderSeatRunnerSample {
  /** Live row from this attempt, including copy-only inspection and raw diagnostics. */
  row: ProviderRunnerAccountStatus;
  identity: RunnerComponentOutcome;
  quota: RunnerComponentOutcome;
  /** Only for runners whose host keeps a cooling ledger. */
  cooling?: RunnerComponentOutcome;
  /** Set when the host's seat list could not be read; absent seats are otherwise gone. */
  seats?: 'failed';
}

export interface ProviderSeatSample {
  /** The execution host could not be resolved; every component failed with it. */
  hostUnavailable?: boolean;
  runners: ProviderSeatRunnerSample[];
}

export type Source = Pick<UpstreamObservation, 'observedAt' | 'error'>;

export interface RunnerSeat {
  row: ProviderRunnerAccountStatus;
  identity: Source;
  quota: Source;
  cooling?: Source;
}

export const HOST_UNAVAILABLE = {
  code: 'PROVIDER_HOST_UNAVAILABLE',
  message: 'Execution host unavailable',
};

function settle(
  previous: Source | undefined,
  outcome: RunnerComponentOutcome,
  at: number,
  error: NonNullable<Source['error']>,
): Source {
  // Absence is a definitive answer; only a failed probe keeps the earlier success age.
  if (outcome !== 'failed') return { observedAt: at };
  return previous?.observedAt === undefined
    ? { error }
    : { observedAt: previous.observedAt, error };
}

function mergeUsage(
  identity: ProviderRunnerUsageMirror | null | undefined,
  quota: ProviderRunnerUsageMirror | null | undefined,
  error: string | undefined,
): ProviderRunnerUsageMirror | null {
  const merged = {
    accountEmail: identity?.accountEmail ?? null,
    ...(identity?.accountIdentity !== undefined
      ? { accountIdentity: identity.accountIdentity }
      : {}),
    ...(identity?.loginExpiresAt !== undefined ? { loginExpiresAt: identity.loginExpiresAt } : {}),
    ...(identity?.authHealth ? { authHealth: identity.authHealth } : {}),
    remainingPercent: quota?.remainingPercent ?? null,
    usedPercent: quota?.usedPercent ?? null,
    resetsAt: quota?.resetsAt ?? null,
    loginMethod: identity?.loginMethod ?? null,
    source: identity?.source ?? null,
    ...(quota?.windows?.length ? { windows: quota.windows } : {}),
    ...(quota?.observedAt ? { observedAt: quota.observedAt } : {}),
    ...(quota?.resetCredits ? { resetCredits: quota.resetCredits } : {}),
    ...(error ? { error } : {}),
  };
  return Object.entries(merged).some(([key, value]) => key !== 'source' && value != null)
    ? merged
    : null;
}

/** A failed quota read leaves only the email: a vaguer name of the account, not another one. */
function namedByEmail(
  usage: Pick<ProviderRunnerUsageMirror, 'accountEmail' | 'accountIdentity'>,
): boolean {
  const { accountEmail, accountIdentity } = usage;
  const key = accountIdentity?.slice(accountIdentity.indexOf(':') + 1);
  return !key || key === accountEmail?.trim().toLowerCase();
}

function sameIdentity(
  a: Pick<ProviderRunnerUsageMirror, 'accountEmail' | 'accountIdentity'> | null | undefined,
  b: Pick<ProviderRunnerUsageMirror, 'accountEmail' | 'accountIdentity'> | null | undefined,
): boolean {
  return (
    (a?.accountEmail ?? null) === (b?.accountEmail ?? null) &&
    ((a?.accountIdentity ?? null) === (b?.accountIdentity ?? null) ||
      Boolean(a?.accountEmail && b && (namedByEmail(a) || namedByEmail(b))))
  );
}

/** A retained quota belongs to the account it was read from, never to a newly active one. */
function sameAccount(previous: RunnerSeat | undefined, sample: ProviderSeatRunnerSample): boolean {
  return (
    sample.identity === 'failed' ||
    (previous?.row.activeLabel === sample.row.activeLabel &&
      sameIdentity(previous.row.usage, sample.row.usage))
  );
}

function isConfirmedAccountSwitch(
  prev: Pick<ProviderRunnerUsageMirror, 'accountEmail' | 'accountIdentity'> | null | undefined,
  next: Pick<ProviderRunnerUsageMirror, 'accountEmail' | 'accountIdentity'> | null | undefined,
): boolean {
  if (
    prev?.accountIdentity &&
    next?.accountIdentity &&
    !(prev.accountEmail === next.accountEmail && (namedByEmail(prev) || namedByEmail(next)))
  ) {
    return prev.accountIdentity !== next.accountIdentity;
  }
  if (prev?.accountEmail && next?.accountEmail) {
    return prev.accountEmail !== next.accountEmail;
  }
  return false;
}

function retainedCoolingForSample(
  previous: RunnerSeat | undefined,
  sample: ProviderSeatRunnerSample,
  at: number,
): ProviderRunnerCoolingEntry[] {
  if (!previous?.row.cooling?.length) return [];
  const prevActiveLabel = previous.row.activeLabel ?? AMBIENT_ACCOUNT_LABEL;
  const nextActiveLabel = sample.row.activeLabel ?? AMBIENT_ACCOUNT_LABEL;
  return previous.row.cooling.filter((entry) => {
    if (entry.expiresAt && !(Date.parse(entry.expiresAt) > at)) return false;
    if (sample.identity === 'failed') return true;
    const prevSeat = previous.row.seats?.find((s) => s.seat?.profile === entry.label);
    const nextSeat = sample.row.seats?.find((s) => s.seat?.profile === entry.label);
    if (prevSeat && nextSeat) return !isConfirmedAccountSwitch(prevSeat, nextSeat);
    if (entry.label === prevActiveLabel && nextActiveLabel === prevActiveLabel) {
      return !isConfirmedAccountSwitch(previous.row.usage, sample.row.usage);
    }
    return true;
  });
}

function mergeCoolingEntries(
  retained: readonly ProviderRunnerCoolingEntry[],
  incoming: readonly ProviderRunnerCoolingEntry[] | undefined,
): ProviderRunnerCoolingEntry[] | undefined {
  if (!retained.length && !incoming?.length) return undefined;
  const byLabel = new Map<string, ProviderRunnerCoolingEntry>();
  // Pools of one seat cool and refill apart.
  const slot = (entry: ProviderRunnerCoolingEntry) => `${entry.label}|${entry.group ?? ''}`;
  for (const entry of retained) byLabel.set(slot(entry), entry);
  for (const entry of incoming ?? []) {
    const existing = byLabel.get(slot(entry));
    const incomingMs = entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
    const existingMs = existing?.expiresAt ? Date.parse(existing.expiresAt) : NaN;
    if (
      !existing ||
      (Number.isFinite(incomingMs) && (!Number.isFinite(existingMs) || incomingMs > existingMs))
    ) {
      byLabel.set(slot(entry), entry);
    }
  }
  return [...byLabel.values()];
}

/**
 * The sampled seat list and active flags are authoritative. A seat whose quota read came back
 * empty keeps its last windows until they reset, but only for the same profile and login.
 */
function mergeSeats(
  previous: readonly ProviderRunnerUsageMirror[] = [],
  sample: ProviderSeatRunnerSample,
  activeLabel: string | null,
  at: number,
  hostUnavailable: boolean,
): ProviderRunnerUsageMirror[] {
  if (hostUnavailable || sample.seats === 'failed')
    return previous.map((row) => ({
      ...row,
      ...(row.seat
        ? {
            seat: {
              ...row.seat,
              active: row.seat.profile === (activeLabel ?? AMBIENT_ACCOUNT_LABEL),
            },
          }
        : {}),
    }));
  return (sample.row.seats ?? []).map((row) => {
    if (row.windows?.length || !row.accountEmail) return row;
    const last = previous.find(
      (entry) =>
        entry.seat?.profile === row.seat?.profile && entry.accountEmail === row.accountEmail,
    );
    const windows = last?.windows?.filter(
      (window) => window.resetsAt && Date.parse(window.resetsAt) > at,
    );
    if (!last || !windows?.length) return row;
    const primary = windows.find((window) => window.kind === 'primary') ?? windows[0]!;
    return {
      ...row,
      remainingPercent: primary.remainingPercent,
      usedPercent: primary.usedPercent,
      resetsAt: primary.resetsAt,
      source: last.source,
      windows,
      ...(last.observedAt ? { observedAt: last.observedAt } : {}),
      ...(last.resetCredits ? { resetCredits: last.resetCredits } : {}),
    };
  });
}

/** A failed component keeps its last successful fields; an independent success still lands. */
export function mergeRunnerSeat(
  previous: RunnerSeat | undefined,
  sample: ProviderSeatRunnerSample,
  at: number,
  hostUnavailable: boolean,
): RunnerSeat {
  const { runner } = sample.row;
  const failure = (code: string, part: string) =>
    hostUnavailable ? HOST_UNAVAILABLE : { code, message: `${runner} ${part} unavailable` };
  const identity = settle(
    previous?.identity,
    sample.identity,
    at,
    failure('PROVIDER_IDENTITY_UNAVAILABLE', 'identity'),
  );
  const quotaHistory = sameAccount(previous, sample) ? previous : undefined;
  const quota = settle(
    quotaHistory?.quota,
    sample.quota,
    at,
    failure('PROVIDER_QUOTA_UNAVAILABLE', 'usage'),
  );
  const cooling =
    sample.cooling &&
    settle(
      previous?.cooling,
      sample.cooling,
      at,
      failure('PROVIDER_COOLING_UNAVAILABLE', 'cooling'),
    );
  const keep = (outcome: RunnerComponentOutcome | undefined, source: Source | undefined) =>
    previous !== undefined && outcome === 'failed' && source?.observedAt !== undefined;
  const identityRow = keep(sample.identity, previous?.identity) ? previous!.row : sample.row;
  const quotaRow = keep(sample.quota, quotaHistory?.quota) ? previous!.row : sample.row;
  const seats = mergeSeats(
    previous?.row.seats,
    sample,
    identityRow.activeLabel,
    at,
    hostUnavailable,
  );
  const coolingEntries =
    sample.cooling === 'failed'
      ? mergeCoolingEntries(retainedCoolingForSample(previous, sample, at), sample.row.cooling)
      : sample.row.cooling;
  return {
    row: {
      ...identityRow,
      cooling: coolingEntries,
      usage: mergeUsage(identityRow.usage, quotaRow.usage, sample.row.usage?.error),
      seats: seats.length ? seats : undefined,
    },
    identity,
    quota,
    ...(cooling ? { cooling } : {}),
  };
}

/** Ready only when every part is; otherwise the oldest known success, never an invented one. */
export function conservativeObservation(parts: UpstreamObservation[]): UpstreamObservation {
  const known = parts.flatMap((part) => (part.observedAt === undefined ? [] : [part.observedAt]));
  const error = parts.find((part) => part.error)?.error;
  if (parts.length && parts.every((part) => part.status === 'ready'))
    return { status: 'ready', observedAt: Math.min(...known) };
  if (!known.length) return { status: 'error', error: error ?? HOST_UNAVAILABLE };
  return { status: 'stale', observedAt: Math.min(...known), ...(error ? { error } : {}) };
}

export function isoTimestamp(at: number | undefined): string {
  return at === undefined ? '' : new Date(at).toISOString();
}
