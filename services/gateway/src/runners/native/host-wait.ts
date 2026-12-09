import {
  isNativeHostNotReadyError,
  isNativeHostVersionSkewError,
  NATIVE_HOST_VERSION_SKEW,
} from '@farmslot/agent-runtime/native/host-unavailable';
import { Methods } from '@farmslot/protocol';

import { routeNativeExecution } from './node.js';

/** A restarting host is back within seconds; this is the ceiling, not the expectation. */
export const NATIVE_HOST_WAIT_MS = 120_000;
const NATIVE_HOST_PROBE_INTERVAL_MS = 1_000;

/** Default bounded wait for a skewed native host to drain active sessions and refresh. */
export const NATIVE_HOST_SKEW_WAIT_MS = 10 * 60_000;
/** Stepped backoff schedule while waiting for a skewed native host to finish draining. */
export const NATIVE_HOST_SKEW_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000, 10_000, 15_000];
const SKEW_CANCEL_CHECK_SLICE_MS = 250;

export interface NativeHostSkewWaitProgress {
  executionNodeId: string;
  attempt: number;
  waitedMs: number;
  budgetMs: number;
  nextDelayMs: number;
  error: Error;
}

export function resolveNativeHostSkewWaitBudgetMs(
  budgetMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (budgetMs !== undefined && Number.isFinite(budgetMs)) {
    return Math.max(0, Math.floor(budgetMs));
  }
  const raw = env.FARMSLOT_NATIVE_HOST_SKEW_WAIT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return NATIVE_HOST_SKEW_WAIT_MS;
}

export function formatNativeHostSkewWaitDetail(progress: NativeHostSkewWaitProgress): string {
  const waitedSec = Math.round(progress.waitedMs / 1000);
  const budgetSec = Math.round(progress.budgetMs / 1000);
  const busyMatch = /\bBusy:\s*([^.]+)\./.exec(progress.error.message);
  const busySuffix = busyMatch ? ` (${busyMatch[1].trim()})` : '';
  return `Waiting for native host refresh on ${progress.executionNodeId} (${waitedSec}s/${budgetSec}s)${busySuffix}`;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return Object.assign(
    new Error(
      typeof signal.reason === 'string' && signal.reason.trim()
        ? signal.reason
        : 'Native host wait was aborted',
    ),
    { name: 'AbortError' },
  );
}

function delayOnceWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(createAbortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

async function sleepInterruptible(
  ms: number,
  signal?: AbortSignal,
  checkCancel?: () => void,
): Promise<void> {
  if (signal?.aborted) throw createAbortError(signal);
  checkCancel?.();
  if (ms <= 0) return;
  const sliceMs = checkCancel ? SKEW_CANCEL_CHECK_SLICE_MS : ms;
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(remaining, sliceMs);
    await delayOnceWithAbort(step, signal);
    remaining -= step;
    if (signal?.aborted) throw createAbortError(signal);
    checkCancel?.();
  }
}

function formatSkewTimeoutError(
  executionNodeId: string,
  waitedMs: number,
  budgetMs: number,
  attempts: number,
  error: Error,
): Error {
  const message =
    budgetMs <= 0
      ? `${error.message} Launch refused without waiting (skew wait budget is 0 s).`
      : `Native host on ${executionNodeId} remained on an older runtime after waiting ${Math.round(waitedMs / 1000)} s of ${Math.round(budgetMs / 1000)} s (${attempts} attempt${attempts === 1 ? '' : 's'}). Retry once active sessions finish draining or refresh the host. Last refusal: ${error.message}`;
  return Object.assign(new Error(message, { cause: error }), { code: NATIVE_HOST_VERSION_SKEW });
}

/**
 * Retry a deterministic pre-admission native operation while the target node's native host
 * drains older sessions after a runtime update.
 *
 * `NATIVE_HOST_VERSION_SKEW` is raised before any worker or session mutation is admitted, so
 * waiting with bounded backoff and retrying is safe. Non-skew errors propagate immediately.
 * Cancellation (`signal` or `checkCancel` / `assertCurrent`) exits immediately without leaking
 * timers. On timeout, throws an actionable error carrying `NATIVE_HOST_VERSION_SKEW`.
 */
export async function retryOnNativeHostVersionSkew<T>(input: {
  executionNodeId: string;
  operation: () => Promise<T>;
  budgetMs?: number;
  backoffMs?: readonly number[];
  /** Checked before every retry (attempts >= 2) to enforce full run/slot admission. */
  assertCurrent?: () => Promise<void> | void;
  /** Lightweight synchronous cancellation check polled during backoff sleeps. */
  checkCancel?: () => void;
  signal?: AbortSignal;
  onWait?: (progress: NativeHostSkewWaitProgress) => Promise<void> | void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<T> {
  const now = input.now ?? Date.now;
  const budgetMs = resolveNativeHostSkewWaitBudgetMs(input.budgetMs);
  const backoff =
    input.backoffMs && input.backoffMs.length > 0 ? input.backoffMs : NATIVE_HOST_SKEW_BACKOFF_MS;
  const sleep =
    input.sleep ??
    ((ms: number, signal?: AbortSignal) => sleepInterruptible(ms, signal, input.checkCancel));
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  let attempts = 0;
  let lastSkewError: Error | undefined;

  for (;;) {
    if (input.signal?.aborted) throw createAbortError(input.signal);
    input.checkCancel?.();
    if (attempts > 0) {
      await input.assertCurrent?.();
      if (input.signal?.aborted) throw createAbortError(input.signal);
      input.checkCancel?.();
      if (lastSkewError && now() > deadline) {
        throw formatSkewTimeoutError(
          input.executionNodeId,
          Math.max(0, now() - startedAt),
          budgetMs,
          attempts,
          lastSkewError,
        );
      }
    }
    attempts += 1;
    try {
      return await input.operation();
    } catch (error) {
      if (!isNativeHostVersionSkewError(error)) throw error;
      if (input.signal?.aborted) throw createAbortError(input.signal);
      input.checkCancel?.();
      const skewError = error as Error;
      lastSkewError = skewError;
      const waitedMs = Math.max(0, now() - startedAt);
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw formatSkewTimeoutError(
          input.executionNodeId,
          waitedMs,
          budgetMs,
          attempts,
          skewError,
        );
      }
      const baseDelay = backoff[Math.min(attempts - 1, backoff.length - 1)]!;
      const nextDelayMs = Math.min(baseDelay, remaining);
      await input.onWait?.({
        executionNodeId: input.executionNodeId,
        attempt: attempts,
        waitedMs,
        budgetMs,
        nextDelayMs,
        error: skewError,
      });
      await sleep(nextDelayMs, input.signal);
    }
  }
}

function describe(waitedMs: number, budgetMs: number): string {
  return budgetMs <= 0
    ? 'the step had no budget left to wait for it'
    : `waited ${Math.round(waitedMs / 1000)} s of ${Math.round(budgetMs / 1000)} s for it to come back`;
}

/**
 * Wait for a native host that is restarting, for callers that have sent nothing.
 *
 * A node deploy or a cleanup recovery takes the host away for seconds while the
 * next one starts, and a launch that refuses in that window fails a step for a
 * condition that resolves itself. The probe is the passive session list: it reads
 * an existing host and never starts one, so waiting here cannot create a session.
 * The caller sends its one request after this resolves.
 *
 * The wait is bounded by the smaller of its own ceiling and the budget the caller
 * has left, and it ends early when `assertCurrent` says the work it would serve is
 * gone — a cancelled run or a reassigned slot must not hold its slot for the window.
 * Any failure that is not a host that never answered propagates unchanged.
 */
export async function waitForNativeHostReady(input: {
  owner: string;
  executionNodeId: string;
  /** What the caller has left to spend. Defaults to the full ceiling. */
  budgetMs?: number;
  assertCurrent?: () => Promise<void> | void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ waitedMs: number; probes: number }> {
  const now = input.now ?? Date.now;
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const budgetMs = Math.min(NATIVE_HOST_WAIT_MS, input.budgetMs ?? NATIVE_HOST_WAIT_MS);
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  let probes = 0;
  for (;;) {
    await input.assertCurrent?.();
    probes += 1;
    try {
      await routeNativeExecution(input.owner, Methods.NATIVE_SESSION_LIST, {
        executionNodeId: input.executionNodeId,
      });
      return { waitedMs: now() - startedAt, probes };
    } catch (error) {
      if (!isNativeHostNotReadyError(error)) throw error;
      const remaining = deadline - now();
      if (remaining <= 0) {
        const waited = describe(now() - startedAt, budgetMs);
        throw Object.assign(
          new Error(
            `${(error as Error).message} The host on ${input.executionNodeId} stayed unavailable: ${waited}.`,
            { cause: error },
          ),
          { code: (error as { code?: string }).code },
        );
      }
      await sleep(Math.min(NATIVE_HOST_PROBE_INTERVAL_MS, remaining));
    }
  }
}

export { isNativeHostNotReadyError };
