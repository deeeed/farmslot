import type { ProviderAccountsSnapshot } from '../contracts/provider-accounts.js';
import type {
  AccountResetCredits,
  NativeSeatQuota,
  ProviderUsageWindow,
} from '../contracts/provider-usage-windows.js';

export interface ProviderAccountsSnapshotParams {
  /** Limit to these machine ids. Omit = all machines present in fleet. */
  machines?: string[];
  /**
   * Wait for a fresh probe instead of accepting a cached snapshot. Probes can
   * take ~20s per machine (identity + CodexBar CLIs), so the gateway serves the
   * last snapshot and refreshes in the background by default; an explicit
   * operator Refresh sets this to get live truth.
   */
  forceRefresh?: boolean;
}

export type ProviderAccountsSnapshotResult = ProviderAccountsSnapshot;

/** One seat, and the account the operator saw on it: a changed login is refused. */
export interface ProviderAccountSeatParams {
  machine: string;
  runner: string;
  /** Seat label (`seat.profile`). */
  profile: string;
  accountRef: string;
}

export type ProviderAccountsResetOptionsParams = ProviderAccountSeatParams;

export interface ProviderAccountsResetOptionsResult {
  /** Absent when the provider reports no banked resets for the account. */
  resetCredits?: AccountResetCredits;
  windows: ProviderUsageWindow[];
  observedAt: string;
  /** An earlier attempt whose outcome never arrived. Only that same attempt can be sent again. */
  unresolved?: { requestId: string; creditId?: string };
}

export interface ProviderAccountsUseResetParams extends ProviderAccountSeatParams {
  /** Omitted: the provider spends its next available credit. */
  creditId?: string;
  /** Names one confirmed attempt. Sending it again never spends a second credit. */
  requestId: string;
}

export const ACCOUNT_RESET_OUTCOMES = [
  'reset',
  'nothingToReset',
  'noCredit',
  'alreadyRedeemed',
] as const;
export type AccountResetOutcome = (typeof ACCOUNT_RESET_OUTCOMES)[number];

/** Node answer to `native.account.useReset`; it carries no provider text. */
export type NativeAccountResetResult =
  | { status: 'answered'; outcome: AccountResetOutcome; quota?: NativeSeatQuota }
  /** Nothing was sent to the provider. */
  | { status: 'refused'; reason: 'identity-changed' | 'unsupported' | 'unavailable' }
  /** Sent, but no answer arrived. Only the same key may be sent again. */
  | { status: 'unknown' };

export interface ProviderAccountsUseResetResult {
  /** The attempt this answers: an earlier one when the request joined or resumed it. */
  requestId: string;
  outcome: AccountResetOutcome;
  /** A new sample showed quota in every window; `unchanged` when no reset was applied. */
  limits: 'confirmed' | 'unconfirmed' | 'unchanged';
}

/** What an operator reads after a reset attempt. */
export function accountResetMessage({
  outcome,
  limits,
}: Pick<ProviderAccountsUseResetResult, 'outcome' | 'limits'>): string {
  if (outcome === 'nothingToReset') return 'Nothing to reset. No credit was used.';
  if (outcome === 'noCredit') return 'No banked reset is available.';
  if (limits !== 'confirmed') return 'Reset applied, new limits not confirmed';
  return outcome === 'reset'
    ? 'Reset applied. New limits confirmed.'
    : 'This reset was already applied. New limits confirmed.';
}
