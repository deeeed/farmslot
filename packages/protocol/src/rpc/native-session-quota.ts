// Quota stops of native chats: what a session's host reports, and when a stopped chat may go on.
import {
  exhaustedQuotaPools,
  exhaustedWindowResetsAt,
  type ProviderUsageWindow,
} from '../contracts/provider-usage-windows.js';

import type { NativeCommandReceipt } from './native-command-receipt.js';
import type { NativeSessionInfo } from './native-session.js';

/** Internal gateway-to-host reads, never public gateway methods. Older hosts refuse them. */
export const NATIVE_SESSION_QUOTA_STATES = 'native.session.quotaStates';
export const NATIVE_SESSION_QUOTA_READ = 'native.session.quotaRead';

/** The host refused a guarded send: another command came after the one it was written for. */
export const NATIVE_SESSION_COMMAND_SUPERSEDED = 'NATIVE_SESSION_COMMAND_SUPERSEDED';

/** Waits between tries after a wake that met the limit again; then the watch stops. */
export const NATIVE_QUOTA_RETRY_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
/** Spreads the wakes of chats that share one account. */
export const NATIVE_QUOTA_WAKE_JITTER_MS = 60_000;
/** A reset this long past is no longer what the person was waiting for. */
export const NATIVE_QUOTA_MAX_OVERDUE_MS = 24 * 60 * 60_000;

/** Where a standalone session stands after its last command; read from host memory alone. */
export interface NativeSessionQuotaState extends Pick<
  NativeSessionInfo,
  'runner' | 'model' | 'effort' | 'profileId' | 'accountContextId' | 'state'
> {
  sessionId: string;
  /** An approval or question is open, or input is still queued. */
  pending: boolean;
  lastCommand?: Pick<NativeCommandReceipt, 'commandId' | 'state' | 'outcome'> & {
    /** The runner's own error code: false when the turn failed on something else than a limit. */
    usageLimited?: boolean;
  };
  /** The newest command whose turn completed; it refills the retry budget. */
  lastCompletedCommandId?: string;
  lastTurnStartedAt?: string;
}

/** A state with a quota sample read for the session's own account. */
export interface NativeSessionQuotaReading {
  state: NativeSessionQuotaState;
  windows: ProviderUsageWindow[];
  /**
   * Codex only: the provider's own permission for ordinary use. Null when it did not say, which
   * never counts as recovered. Absent for runners without such a flag.
   */
  ordinaryUsageAllowed?: boolean | null;
}

/** A chat whose last turn failed on a spent account, as the banner shows it. */
export interface NativeSessionQuotaStop {
  failedCommandId: string;
  /** Opaque account reference; never an email. */
  accountRef: string;
  group?: string;
  resetsAt: string;
  /** Automatic retries are used up until a turn completes. */
  retriesExhausted?: true;
}

/** `native.session.quota.stopped`, to the chat owner's own connections: auto-resume gave up. */
export interface NativeSessionQuotaStoppedPayload {
  sessionId: string;
  executionNodeId: string;
  message: string;
}

const poolWindows = (windows: readonly ProviderUsageWindow[], group: string | undefined) =>
  group ? windows.filter((window) => window.group === group) : windows;

/** The latest reset among the account's spent windows, in the model's own pool when known. */
export function nativeQuotaSpentUntil(
  reading: Pick<NativeSessionQuotaReading, 'windows' | 'ordinaryUsageAllowed'>,
  group: string | undefined,
  nowMs: number,
): string | null {
  // The provider allows ordinary use, so the turn failed for another reason.
  if (reading.ordinaryUsageAllowed === true) return null;
  return exhaustedWindowResetsAt(poolWindows(reading.windows, group), nowMs);
}

/** The pool to watch: the model's, else the only spent one. */
export function nativeQuotaSpentGroup(
  windows: readonly ProviderUsageWindow[],
  modelGroup: string | undefined,
  nowMs: number,
): string | undefined {
  if (modelGroup) return modelGroup;
  const spent = exhaustedQuotaPools(windows, nowMs);
  return spent.length === 1 ? spent[0]!.group : undefined;
}

/**
 * Whether the account takes ordinary use again. A provider permission decides alone when the
 * runner has one; percentages and reset times never stand in for it.
 */
export function nativeQuotaRecovered(
  reading: Pick<NativeSessionQuotaReading, 'windows' | 'ordinaryUsageAllowed'>,
  watch: { group?: string; resetsAt: string },
  nowMs: number,
): boolean {
  if (reading.ordinaryUsageAllowed !== undefined) return reading.ordinaryUsageAllowed === true;
  const windows = poolWindows(reading.windows, watch.group);
  if (exhaustedWindowResetsAt(windows, nowMs)) return false;
  if (nowMs >= Date.parse(watch.resetsAt)) return true;
  // Before the reset only a sample that shows quota left in every window is evidence.
  return (
    windows.length > 0 &&
    windows.every(({ remainingPercent }) => remainingPercent !== null && remainingPercent > 0)
  );
}

export function isNativeSessionQuotaState(value: unknown): value is NativeSessionQuotaState {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    ['sessionId', 'runner', 'accountContextId', 'state'].every(
      (key) => typeof row[key] === 'string',
    ) && typeof row.pending === 'boolean'
  );
}

export function isNativeSessionQuotaReading(value: unknown): value is NativeSessionQuotaReading {
  if (!value || typeof value !== 'object') return false;
  const { state, windows, ordinaryUsageAllowed: allowed } = value as Record<string, unknown>;
  return (
    isNativeSessionQuotaState(state) &&
    Array.isArray(windows) &&
    (allowed === undefined || allowed === null || typeof allowed === 'boolean')
  );
}
