import { NodeLinkFailure, type NodeLinkGrant } from '@farmslot/protocol';

/** Bounded backoff schedule for pre-admission node grant capacity bursts (3.35s total). */
export const NODE_LINK_AUTHORIZE_CAPACITY_BACKOFF_MS: readonly number[] = [
  100, 250, 500, 1000, 1500,
];

export function isRetryableNodeLinkAuthorizeError(error: unknown): boolean {
  return (
    error instanceof NodeLinkFailure &&
    (error.code === 'CAPACITY' || error.code === 'BACKPRESSURE') &&
    error.details?.admitted === false
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted while waiting to retry node-link authorization.'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason ?? new Error('Aborted while waiting to retry node-link authorization.'),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface AuthorizeRetryOptions {
  deadlineMs?: number;
  signal?: AbortSignal;
  assertCurrent: () => Promise<void>;
  backoffMs?: readonly number[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Retry `node.link.authorize` with bounded backoff when the node temporarily
 * reports pre-admission `CAPACITY` or `BACKPRESSURE` (`admitted: false`).
 * No command has been sent yet, so retrying the same grant key is side-effect free.
 */
export async function authorizeNodeLinkGrantWithBackoff<TGrant>(
  authorize: (grant: TGrant) => Promise<unknown>,
  buildGrant: () => TGrant,
  options: AuthorizeRetryOptions,
): Promise<void> {
  const schedule = options.backoffMs ?? NODE_LINK_AUTHORIZE_CAPACITY_BACKOFF_MS;
  const wait = options.sleep ?? sleepAbortable;
  let attempt = 0;
  for (;;) {
    try {
      await authorize(buildGrant());
      return;
    } catch (error) {
      if (!isRetryableNodeLinkAuthorizeError(error) || attempt >= schedule.length) {
        throw error;
      }
      const delayMs = schedule[attempt++]!;
      if (options.deadlineMs !== undefined && Date.now() + delayMs >= options.deadlineMs) {
        throw error;
      }
      await wait(delayMs, options.signal);
      await options.assertCurrent();
      options.signal?.throwIfAborted();
    }
  }
}

/** The grant as sent: it outlives the command's admission deadline, which stays fixed. */
export function renewedIntentGrant(intent: { grant: NodeLinkGrant }): NodeLinkGrant {
  return { ...intent.grant, expiresAt: Math.max(intent.grant.expiresAt, Date.now() + 60_000) };
}

/**
 * Renew and authorize an unsent intent's execution grant with bounded pre-admission
 * capacity backoff while keeping the command's fixed admission deadline intact.
 */
export function authorizeNodeLinkIntentGrant(
  intent: { grant: NodeLinkGrant; command: { expiresAt: number } },
  call: (method: string, params: NodeLinkGrant) => Promise<unknown>,
  signal: AbortSignal | undefined,
  assertCurrent: () => Promise<void>,
): Promise<void> {
  return authorizeNodeLinkGrantWithBackoff(
    (nextGrant) => call('node.link.authorize', nextGrant),
    () => renewedIntentGrant(intent),
    { deadlineMs: intent.command.expiresAt, signal, assertCurrent },
  );
}
