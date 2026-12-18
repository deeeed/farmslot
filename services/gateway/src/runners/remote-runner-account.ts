/** Observe one runner's native account on a connected node (`native.account.observe`). */
import type { NativeAccountObservation } from '@farmslot/protocol';

import type { ConnectedNode } from '../fleet/machine-registry.js';
import { sendNodeRequest } from '../fleet/node-rpc.js';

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
