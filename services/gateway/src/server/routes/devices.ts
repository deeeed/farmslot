// devices.ts — Device fleet, interactive control and shared-device cleanup routes (ADR-081)

import {
  type DeviceControlReleaseParams,
  type DeviceControlReleaseResult,
  type DeviceControlTakeOverParams,
  type DeviceInputParams,
  type DeviceInputResult,
  type DeviceInventoryFleetParams,
  type DeviceToolsHostParams,
  type DeviceToolsUiParams,
  Methods,
  type RuntimeCapabilityRetryCleanParams,
} from '@farmslot/protocol';

import { type ControlCaller, endRevokedControl } from '../../device-control/control-sessions.js';
import { runHostTool, runUiTool, sendDeviceInput } from '../../device-control/input-and-tools.js';
import { releaseDevice, takeOverDevice } from '../../device-control/takeover.js';
import { deviceInventoryFleet } from '../../fleet/device-fleet-inventory.js';
import { runtimeCapabilityRetryClean } from '../../methods/shared-device-admin.js';
import type { PrincipalGenerationLookup } from '../../runtime-capabilities/shared-devices/authority.js';
import type { GatewayAuthRuntime } from '../../security/auth.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';

import { type DomainRouteContext, type DomainRouteTable, routePrincipal } from './types.js';

const watchedCredentialStores = new WeakSet<GatewayAuthRuntime>();

/** Control ends with the authority that took it, before the client's socket is closed. */
function watchCredentials(runtime: GatewayAuthRuntime): void {
  if (watchedCredentialStores.has(runtime)) return;
  watchedCredentialStores.add(runtime);
  runtime.store.onChange(() => endRevokedControl());
}

function generationLookup(runtime: GatewayAuthRuntime): PrincipalGenerationLookup {
  return (principalId) => {
    const stored = runtime.store.findPrincipal(principalId);
    if (stored) return stored.generation ?? 0;
    // Solo mode has no stored identities, only the local admin.
    const solo = runtime.resolver.resolvePrincipalId(principalId);
    return solo.ok ? (solo.principal.generation ?? 0) : null;
  };
}

function controlCaller(ctx: DomainRouteContext): ControlCaller {
  const { authRuntime, state } = ctx;
  const principal = routePrincipal(ctx);
  // A person session keeps its id across token refreshes; the access token does not.
  const credentialOf = () => {
    const ref = state.authentication;
    return ref?.kind === 'credential' ? ref.credentialId : ref?.sessionId;
  };
  const credentialId = credentialOf();
  const authority = JSON.stringify([principal, credentialId]);
  watchCredentials(authRuntime);
  return {
    principal,
    clientId: state.id,
    ...(credentialId ? { credentialId } : {}),
    currentGeneration: generationLookup(authRuntime),
    stillAuthorized: () => {
      try {
        const current = authorizeGatewayMethod(
          authRuntime,
          state,
          Methods.DEVICE_CONTROL_TAKE_OVER,
        );
        return JSON.stringify([current, credentialOf()]) === authority;
      } catch {
        // Any failure to resolve the authority means it can no longer hold a device.
        return false;
      }
    },
    connected: () => ctx.isActiveClient(state),
    broadcast: (event, payload) =>
      ctx.broadcast({ type: 'event', event, payload, seq: ctx.nextEventSeq() }),
  };
}

export const deviceRoutes: DomainRouteTable = {
  [Methods.DEVICE_INVENTORY_FLEET]: (p, ctx) =>
    deviceInventoryFleet(p as DeviceInventoryFleetParams | undefined, routePrincipal(ctx)),
  [Methods.DEVICE_CONTROL_TAKE_OVER]: (p, ctx) =>
    takeOverDevice(p as DeviceControlTakeOverParams, controlCaller(ctx)),
  [Methods.DEVICE_CONTROL_RELEASE]: async (p, ctx): Promise<DeviceControlReleaseResult> => ({
    ok: true,
    released: await releaseDevice(
      (p as DeviceControlReleaseParams | undefined)?.controlId,
      controlCaller(ctx),
    ),
  }),
  [Methods.DEVICE_INPUT]: async (p, ctx): Promise<DeviceInputResult> => {
    await sendDeviceInput(p as DeviceInputParams, controlCaller(ctx));
    return { ok: true };
  },
  [Methods.DEVICE_TOOLS_UI]: (p, ctx) => runUiTool(p as DeviceToolsUiParams, controlCaller(ctx)),
  [Methods.DEVICE_TOOLS_HOST]: (p, ctx) =>
    runHostTool(p as DeviceToolsHostParams, controlCaller(ctx)),
  [Methods.RUNTIME_CAPABILITY_RETRY_CLEAN]: (p, ctx) =>
    runtimeCapabilityRetryClean(
      p as RuntimeCapabilityRetryCleanParams,
      routePrincipal(ctx),
      generationLookup(ctx.authRuntime),
    ),
};
