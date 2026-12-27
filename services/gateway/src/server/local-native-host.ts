import { NativeHostKeeper } from '@farmslot/agent-runtime/native';
import {
  type NativeHostDrainClient,
  NativeHostDrainMonitor,
} from '@farmslot/agent-runtime/native/host-drain';
import { NativeSourceUnavailable } from '@farmslot/agent-runtime/native/observation';
import type { NativeSessionInfo } from '@farmslot/protocol';

import { getCopilotRuntime } from '../copilot-runtime/controller.js';
import { nativeObservations } from '../resources/native-observations.js';
import {
  gatewayNativeRefreshPolicy,
  refreshGatewayLocalNativeHost,
} from '../runners/native/host-refresh.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { localNativeOwner, ownsLocalNativeProfile } from '../security/native-owner.js';

const keeper = new NativeHostKeeper(nativeSessionManager);
let drainMonitor: NativeHostDrainMonitor | undefined;
let stopped = false;
/** Changes at every start and stop, so a startup superseded by either does nothing more. */
let startup = 0;
let hostSettled = false;
let observedOwner: string | undefined;

/**
 * Starts local observation for the current effective owner, and restarts it when credential
 * changes move ownership (activation, a second person retired), and stops it when no principal
 * owns the local node. Every local read and control also re-checks `ownsLocalNativeProfile`.
 */
export function reconcileLocalNativeObservation(): void {
  if (!hostSettled || stopped) return;
  const configured = localNativeOwner();
  const owner = configured && ownsLocalNativeProfile(configured) ? configured : undefined;
  if (owner === observedOwner) return;
  observedOwner = owner;
  // No owner can read the source any more: stop its watchers and polling.
  if (!owner) return nativeObservations.stopLocal();
  nativeObservations.startLocal(owner).catch((error) => {
    if (!(error instanceof NativeSourceUnavailable)) throw error;
    // Source failure is published and marked reads expose error/Retry; reads start no host.
  });
}

/** Lets a test run the startup refresh and its drain against a host of its own. */
export interface LocalNativeHostOptions {
  client?: NativeHostDrainClient;
  drainPollIntervalMs?: number;
}

/** Whether the running host still waits for a refresh; one in transition may, so it counts. */
function hostUpdatePending(client: NativeHostDrainClient): boolean {
  try {
    return client.metadata().hostUpdatePending === true;
  } catch (error) {
    // The monitor's first check disarms it when there is no host after all.
    if (error instanceof Error && 'code' in error && error.code === 'NATIVE_SOURCE_UNAVAILABLE')
      return true;
    throw error;
  }
}

/**
 * Brings the gateway's own native host up to date, keeps it running, and observes it.
 *
 * A deploy can leave the host on the previous runtime: refresh it, start the current one when
 * that stopped it, and immediately re-hydrate any gracefully retired idle standalone/Co-Pilot
 * sessions before observing it. A busy host keeps running, and a drain monitor refreshes it the
 * same way once its sessions are idle: blind trials on local slots refuse a stale host, and
 * without a launch nothing else would replace it. Tests never touch the operator's host: every
 * test runner context counts, as for the backlog store (node --test sets 'child-v8').
 */
export function startLocalNativeHost(options: LocalNativeHostOptions = {}): void {
  stopped = false;
  const current = ++startup;
  hostSettled = false;
  observedOwner = undefined;
  drainMonitor?.dispose();
  const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
  // A validation stack may share the operator's home, and must not start or refresh a host there.
  const ownsHost = process.env.FARMSLOT_DISABLE_ORCHESTRATION !== '1';
  const client = ownsHost
    ? (options.client ?? (inTest ? undefined : nativeSessionManager))
    : undefined;
  const onRehydrated = (session: NativeSessionInfo) =>
    getCopilotRuntime().onNativeSessionRehydrated(session);
  const monitor = client
    ? new NativeHostDrainMonitor(client, {
        pollIntervalMs: options.drainPollIntervalMs,
        workerKeepPolicy: gatewayNativeRefreshPolicy,
        onRehydrated,
      })
    : undefined;
  drainMonitor = monitor;
  const refreshed = client
    ? refreshGatewayLocalNativeHost(client, {
        onRehydrated,
        shouldContinue: () => current === startup,
      })
        // Startup goes on without it: the drain monitor and launches retry the refresh, and
        // observation reports an unavailable host rather than blocking the gateway.
        .catch((error: unknown) => console.error('[native] local host refresh failed:', error))
    : Promise.resolve();
  void refreshed.then(() => {
    if (current !== startup) return;
    if (ownsHost && !inTest) keeper.start();
    if (client && hostUpdatePending(client)) monitor?.arm();
    hostSettled = true;
    reconcileLocalNativeObservation();
  });
}

/** Whether a stale local host is waiting for its sessions to go idle. */
export function localNativeHostDrainArmed(): boolean {
  return drainMonitor?.isArmed ?? false;
}

export function stopLocalNativeHostKeeper(): void {
  stopped = true;
  startup++;
  keeper.stop();
  drainMonitor?.dispose();
}
