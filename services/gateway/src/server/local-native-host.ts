import { NativeHostKeeper } from '@farmslot/agent-runtime/native';
import { NativeSourceUnavailable } from '@farmslot/agent-runtime/native/observation';

import { getCopilotRuntime } from '../copilot-runtime/controller.js';
import { nativeObservations } from '../resources/native-observations.js';
import { refreshGatewayLocalNativeHost } from '../runners/native/host-refresh.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { localNativeOwner, ownsLocalNativeProfile } from '../security/native-owner.js';

const keeper = new NativeHostKeeper(nativeSessionManager);
let stopped = false;
let hostSettled = false;
let observedOwner: string | undefined;

/** The owner local observation last started for; exposed for credential-change proofs. */
export function localObservationOwner(): string | undefined {
  return observedOwner;
}

/**
 * Starts local observation for the current effective owner, and restarts it when credential
 * changes move ownership (activation, a second person retired). A former owner keeps no access:
 * every local read and control re-checks `ownsLocalNativeProfile`.
 */
export function reconcileLocalNativeObservation(): void {
  if (!hostSettled || stopped) return;
  const configured = localNativeOwner();
  const owner = configured && ownsLocalNativeProfile(configured) ? configured : undefined;
  if (owner === observedOwner) return;
  observedOwner = owner;
  if (!owner) return;
  nativeObservations.startLocal(owner).catch((error) => {
    if (!(error instanceof NativeSourceUnavailable)) throw error;
    // Source failure is published and marked reads expose error/Retry; reads start no host.
  });
}

/**
 * Brings the gateway's own native host up to date, keeps it running, and observes it.
 *
 * A deploy can leave the host on the previous runtime: refresh it, start the current one when
 * that stopped it, and immediately re-hydrate any gracefully retired idle standalone/Co-Pilot
 * sessions before observing it. A busy host keeps running and refreshes at a later launch. Tests
 * never touch the operator's host: every test runner context counts, as for the backlog store
 * (node --test sets 'child-v8').
 */
export function startLocalNativeHost(): void {
  stopped = false;
  hostSettled = false;
  observedOwner = undefined;
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
  const refreshed = inTest
    ? Promise.resolve()
    : refreshGatewayLocalNativeHost(nativeSessionManager, {
        onRehydrated: (session) => getCopilotRuntime().onNativeSessionRehydrated(session),
      })
        // Startup goes on without it: launches retry the refresh, and observation reports
        // an unavailable host rather than blocking the gateway.
        .catch((error: unknown) => console.error('[native] local host refresh failed:', error));
  void refreshed.then(() => {
    // A validation stack may share the operator's home, and must not start a host there.
    if (!inTest && !stopped && process.env.FARMSLOT_DISABLE_ORCHESTRATION !== '1') keeper.start();
    hostSettled = true;
    reconcileLocalNativeObservation();
  });
}

export function stopLocalNativeHostKeeper(): void {
  stopped = true;
  keeper.stop();
}
