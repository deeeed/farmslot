/** One runner's native account on a connected node (`native.account.observe`, `.useReset`). */
import {
  ACCOUNT_RESET_OUTCOMES,
  type NativeAccountObservation,
  type NativeAccountResetResult,
  nativeSeatQuota,
} from '@farmslot/protocol';

import type { ConnectedNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';
import { NodeRequestNotAcceptedError } from '../fleet/node-transport-errors.js';

function isNativeAccountObservation(
  value: unknown,
  runner: NativeAccountObservation['runner'],
): value is NativeAccountObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<NativeAccountObservation>;
  return (
    candidate.runner === runner &&
    typeof candidate.installed === 'boolean' &&
    (candidate.login === 'authenticated' ||
      candidate.login === 'signed-out' ||
      candidate.login === 'unavailable')
  );
}

type RemoteAccountObservation =
  | { observation: NativeAccountObservation; error?: never }
  | { observation?: never; error: string };

export async function observeRemoteRunnerAccount(
  node: ConnectedNode,
  runner: NativeAccountObservation['runner'],
  executable?: string,
  env?: Record<string, string>,
  unsetEnv?: readonly string[],
  quota?: boolean,
  resetDetails?: boolean,
): Promise<RemoteAccountObservation> {
  let value: unknown;
  try {
    value = await sendNodeRequest(
      node,
      'native.account.observe',
      {
        runner,
        cwd: '/',
        ...(executable?.trim() ? { executable: executable.trim() } : {}),
        ...(env ? { env } : {}),
        ...(unsetEnv?.length ? { unsetEnv: [...unsetEnv] } : {}),
        ...(quota ? { quota } : {}),
        ...(resetDetails ? { resetDetails } : {}),
      },
      { timeout: 15_000, requireSameConnection: true },
    );
  } catch (error) {
    // A transport or node failure leaves this runner's retained identity stale for this sample.
    return { error: error instanceof Error ? error.message : 'status-unavailable' };
  }
  return isNativeAccountObservation(value, runner)
    ? { observation: value }
    : { error: 'malformed-status' };
}

/** Login check, one provider answer and up to three reads after it. */
const RESET_TIMEOUT_MS = 90_000;

function resetResult(value: unknown): NativeAccountResetResult {
  const raw = (value ?? {}) as { status?: unknown; outcome?: unknown; reason?: unknown };
  const outcome = ACCOUNT_RESET_OUTCOMES.find((known) => known === raw.outcome);
  if (raw.status === 'answered' && outcome) {
    const quota = nativeSeatQuota(Reflect.get(raw, 'quota'));
    return { status: 'answered', outcome, ...(quota ? { quota } : {}) };
  }
  const reason = (['identity-changed', 'unsupported', 'unavailable'] as const).find(
    (known) => known === raw.reason,
  );
  return raw.status === 'refused' && reason ? { status: 'refused', reason } : { status: 'unknown' };
}

/** Anything but a clear answer after the frame left is `unknown`: the node may have spent it. */
export async function useRemoteRunnerReset(
  node: ConnectedNode,
  runner: string,
  seat: { executable?: string; env: Record<string, string>; unset: readonly string[] },
  request: { expectedIdentity: string; idempotencyKey: string; creditId?: string },
): Promise<NativeAccountResetResult> {
  try {
    return resetResult(
      await sendNodeRequest(
        node,
        'native.account.useReset',
        {
          runner,
          cwd: '/',
          ...(seat.executable ? { executable: seat.executable } : {}),
          env: seat.env,
          ...(seat.unset.length ? { unsetEnv: [...seat.unset] } : {}),
          ...request,
        },
        { timeout: RESET_TIMEOUT_MS, requireSameConnection: true },
      ),
    );
  } catch (error) {
    if (error instanceof NodeRequestNotAcceptedError)
      return { status: 'refused', reason: 'unavailable' };
    // The error is not kept: a node's text may name the account.
    console.warn(`[account-resets] ${node.machine}/${runner} reset answer lost`);
    return { status: 'unknown' };
  }
}
