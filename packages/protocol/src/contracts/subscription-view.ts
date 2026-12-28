/** Subscriptions screen model: masked emails, quota pace, and what each provider has left. */
import type { FleetAccountSummary } from './provider-fleet-accounts.js';
import type { SeatQuotaWindowModel } from './provider-quota-view.js';
import type { AccountResetCredits } from './provider-usage-windows.js';
import { formatResetCountdown } from './reset-countdown.js';

/** Shown for a login whose host reports no account. Such rows are never merged by guesswork. */
export const UNIDENTIFIED_ACCOUNT_LABEL = 'Account not identified';

/** "a•••@e•••.com": enough to tell two accounts apart, not enough to write to one. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const suffix = dot > 0 ? domain.slice(dot) : '';
  return `${email.slice(0, 1)}•••@${domain.slice(0, 1)}•••${suffix}`;
}

/** An account's name on screen: its masked email unless the viewer revealed it. */
export function accountDisplayName(email: string | null | undefined, revealed = false): string {
  if (!email) return UNIDENTIFIED_ACCOUNT_LABEL;
  return revealed ? email : maskEmail(email);
}

/** "2 banked resets, next expires in 3d"; null when the provider reports none. */
export function resetCreditsLabel(
  credits: AccountResetCredits | null | undefined,
  nowMs: number,
): string | null {
  if (!credits?.availableCount) return null;
  const count = credits.availableCount;
  const expires = formatResetCountdown(credits.nextExpiresAt, nowMs);
  return `${count} banked ${count === 1 ? 'reset' : 'resets'}${
    expires
      ? `, ${count === 1 ? '' : 'next '}expires ${expires === 'now' ? 'now' : `in ${expires}`}`
      : ''
  }`;
}

/** Points between use and even spending that are worth pointing out. */
export const PACE_GAP_POINTS = 5;

export interface QuotaPace {
  /** Percent of the window that has passed: where even spending would be now. */
  expected: number;
  /** Used minus expected, in points. */
  gap: number;
  state: 'ahead' | 'behind' | 'even';
}

/** Use against even spending; null without a percentage, a reset or a window length. */
export function quotaPace(
  window: Pick<SeatQuotaWindowModel, 'used' | 'resetsAt' | 'windowMinutes'>,
  nowMs: number,
): QuotaPace | null {
  if (window.used === null || !window.resetsAt || !window.windowMinutes) return null;
  const left = Date.parse(window.resetsAt) - nowMs;
  const length = window.windowMinutes * 60_000;
  if (!(left > 0) || left > length) return null;
  const expected = Math.round((1 - left / length) * 100);
  const gap = window.used - expected;
  return {
    expected,
    gap,
    state: gap > PACE_GAP_POINTS ? 'ahead' : gap < -PACE_GAP_POINTS ? 'behind' : 'even',
  };
}

/** The spent windows of one pool; the pool serves again once the last of them resets. */
function poolReopensAt(windows: readonly SeatQuotaWindowModel[]): number | null | undefined {
  const spent = windows.filter((window) => window.used !== null && window.used >= 100);
  if (!spent.length) return undefined;
  const resets = spent.map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : NaN));
  return resets.every(Number.isFinite) ? Math.max(...resets) : null;
}

/** Undefined while some pool serves; else when the first one does again (null: unknown). */
function accountReopensAt(account: FleetAccountSummary): number | null | undefined {
  const pools = new Map<string | null, SeatQuotaWindowModel[]>();
  for (const window of account.windows)
    pools.set(window.group, [...(pools.get(window.group) ?? []), window]);
  const reopens = [...pools.values()].map(poolReopensAt);
  if (!account.cooling && (!reopens.length || reopens.includes(undefined))) return undefined;
  const known = reopens.flatMap((at) => (typeof at === 'number' ? [at] : []));
  return known.length ? Math.min(...known) : null;
}

/** Whether anything was read about this login; an installed runner alone is not an account. */
export function hasAccountEvidence(account: FleetAccountSummary): boolean {
  return Boolean(
    account.email || account.windows.length || account.authHealth || account.loginMethod,
  );
}

export interface ProviderCapacity {
  total: number;
  available: number;
  /** When the first unavailable account serves again, for accounts whose reset is known. */
  nextRefillAt: string | null;
}

/**
 * How many of a provider's accounts serve now. Counted, never averaged: a percentage of one plan
 * says nothing about another.
 */
export function providerCapacity(accounts: readonly FleetAccountSummary[]): ProviderCapacity {
  let available = 0;
  const refills: number[] = [];
  for (const account of accounts) {
    if (account.authHealth === 'expired' || account.authHealth === 'signed_out') continue;
    // Neither quota nor a checked login: it counts in the total, not as available.
    if (!account.windows.length && !account.authHealth) continue;
    const reopensAt = accountReopensAt(account);
    if (reopensAt === undefined) available++;
    else if (reopensAt !== null) refills.push(reopensAt);
  }
  return {
    total: accounts.length,
    available,
    nextRefillAt: refills.length ? new Date(Math.min(...refills)).toISOString() : null,
  };
}

const NUMBERS = 'None One Two Three Four Five Six Seven Eight Nine Ten'.split(' ');

/** "Two of three Claude accounts available, next refill in 40m". */
export function providerCapacityLabel(
  provider: string,
  capacity: ProviderCapacity,
  nowMs: number,
): string {
  const { total, available, nextRefillAt } = capacity;
  const name = provider.charAt(0).toUpperCase() + provider.slice(1);
  const refill = formatResetCountdown(nextRefillAt, nowMs);
  const count = `${NUMBERS[available] ?? available} of ${(NUMBERS[total] ?? String(total)).toLowerCase()}`;
  return `${count} ${name} ${total === 1 ? 'account' : 'accounts'} available${
    refill ? `, next refill ${refill === 'now' ? 'due now' : `in ${refill}`}` : ''
  }`;
}

/** Free text from a provider or a seat label, with any email in it masked. */
export function maskEmailText(text: string): string {
  return text.replace(/[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]+/g, maskEmail);
}
