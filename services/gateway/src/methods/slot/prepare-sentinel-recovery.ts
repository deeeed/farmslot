export interface PrepareSentinelReadResult {
  stdout: string;
  exitCode: number;
}

export const SENTINEL_RECOVERY_MISSING_TIMEOUT_MS = 6_000;
export const SENTINEL_RECOVERY_POLL_TIMEOUT_MS = 5_000;
export const SENTINEL_RECOVERY_UNREACHABLE_TIMEOUT_MS = 30_000;
export const SENTINEL_RECOVERY_RETRY_INTERVAL_MS = 500;

export interface RecoverPrepareSentinelOptions {
  readSentinel: (timeoutMs: number) => Promise<PrepareSentinelReadResult | null>;
  parseSentinel: (stdout: string) => number | null;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Optional real-time race ceiling for an in-flight `readSentinel` promise.
   * Defaults to `unreachableTimeoutMs` when using wall-clock `Date.now`, or
   * disabled when a synthetic `now` clock is injected without `raceInFlight`.
   */
  raceInFlight?: boolean;
  pollTimeoutMs?: number;
  missingTimeoutMs?: number;
  unreachableTimeoutMs?: number;
  retryIntervalMs?: number;
}

type BoundedReadOutcome =
  | { kind: 'result'; result: PrepareSentinelReadResult | null }
  | { kind: 'aborted' }
  | { kind: 'deadline' };

async function readWithinBudget(
  readPromise: Promise<PrepareSentinelReadResult | null>,
  remainingMs: number,
  signal: AbortSignal | undefined,
  enforceTimer: boolean,
): Promise<BoundedReadOutcome> {
  if (signal?.aborted) return { kind: 'aborted' };
  const racers: Array<Promise<BoundedReadOutcome>> = [
    readPromise.then(
      (result) => ({ kind: 'result', result }),
      () => ({ kind: 'result', result: null }),
    ),
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  if (enforceTimer) {
    racers.push(
      new Promise<BoundedReadOutcome>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'deadline' }), Math.max(1, remainingMs));
      }),
    );
  }
  if (signal) {
    racers.push(
      new Promise<BoundedReadOutcome>((resolve) => {
        onAbort = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    );
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Recover the real prepare exit code after the tmux window disappears.
 *
 * Separates confirmed missing-sentinel polls (`test -f ... && cat ...` returning
 * exit 1, or exit 0 with an unrecognized/foreign nonce — bounded by
 * `missingTimeoutMs`, default 6 s so SIGHUP trap cleanup can write 129) from
 * unavailable reads (`readSentinel` returning `null` or a non-0/non-1 failure
 * such as executor timeout exit 124), which get a wider bounded retry window
 * (`unreachableTimeoutMs`, default 30 s) so host congestion does not turn an
 * already succeeded exit-0 prepare into exit 1.
 */
export async function recoverPrepareSentinel(opts: RecoverPrepareSentinelOptions): Promise<number> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const enforceTimer = opts.raceInFlight ?? opts.now === undefined;
  const pollTimeoutMs = opts.pollTimeoutMs ?? SENTINEL_RECOVERY_POLL_TIMEOUT_MS;
  const missingTimeoutMs = opts.missingTimeoutMs ?? SENTINEL_RECOVERY_MISSING_TIMEOUT_MS;
  const unreachableTimeoutMs =
    opts.unreachableTimeoutMs ?? SENTINEL_RECOVERY_UNREACHABLE_TIMEOUT_MS;
  const retryIntervalMs = opts.retryIntervalMs ?? SENTINEL_RECOVERY_RETRY_INTERVAL_MS;

  const unreachableDeadline = now() + unreachableTimeoutMs;
  let firstReadableMissAt: number | null = null;

  while (true) {
    if (opts.signal?.aborted) return 130;
    const remainingBudgetMs = unreachableDeadline - now();
    if (remainingBudgetMs <= 0) return 1;
    const boundedTimeoutMs = Math.min(pollTimeoutMs, Math.max(1, remainingBudgetMs));
    const outcome = await readWithinBudget(
      opts.readSentinel(boundedTimeoutMs),
      remainingBudgetMs,
      opts.signal,
      enforceTimer,
    );
    if (outcome.kind === 'aborted' || opts.signal?.aborted) return 130;
    if (outcome.kind === 'deadline' || now() > unreachableDeadline) return 1;
    const r = outcome.result;
    if (r && (r.exitCode === 0 || r.exitCode === 1)) {
      const recovered = r.exitCode === 0 ? opts.parseSentinel(r.stdout) : null;
      if (recovered !== null) return recovered;
      if (firstReadableMissAt === null) firstReadableMissAt = now();
      if (now() - firstReadableMissAt >= missingTimeoutMs) return 1;
    } else if (now() >= unreachableDeadline) {
      return 1;
    }
    const remainingAfterPollMs = unreachableDeadline - now();
    if (remainingAfterPollMs <= 0) return 1;
    await sleep(Math.min(retryIntervalMs, remainingAfterPollMs));
  }
}
