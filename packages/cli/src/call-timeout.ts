import { EVAL_TRIAL_START_TIMEOUT_MS, Methods } from '@farmslot/protocol';

/**
 * A long-lived connection's wait for one reply. A trial start outlasts the gateway's admission
 * deadline: the gateway cannot see a reply the client stopped waiting for on an open socket.
 */
export function connectionCallTimeoutMs(method: string, timeout: number): number {
  return method === Methods.EVAL_TRIAL_START
    ? Math.max(timeout, EVAL_TRIAL_START_TIMEOUT_MS)
    : timeout;
}
