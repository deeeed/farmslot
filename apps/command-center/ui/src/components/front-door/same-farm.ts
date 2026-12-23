import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';

/** True while this page still shows the farm an answer belongs to. */
export function sameFarm(): () => boolean {
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  return () => workspace === getResourceWorkspaceKey() && epoch === gateway.connectionEpoch;
}

/** Before a second request that must reach the farm the first one did. */
export function requireSameFarm(current: () => boolean): void {
  if (!current()) throw new Error('The gateway connection changed. Try again.');
}
