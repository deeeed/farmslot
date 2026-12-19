import {
  type DeviceControlOverride,
  DeviceControlRefusal,
  type RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import type { LegOutcome } from '../shared-devices/handoff.js';
import { reinstallInWindow } from '../shared-devices/registry-hooks.js';
import { advanceWindowEpoch, windowById } from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { RegistryContext } from './core.js';
import { rollbackLeases } from './rollback.js';

/** The durable side of ADR-081 §4.4: every change to a window a person controls. */
function controlledWindow(
  snapshot: RuntimeCapabilityStoreSnapshot,
  windowId: string,
  controlId: string,
): RuntimeCapabilityWindow {
  const window = windowById(snapshot, windowId);
  if (window?.state === 'ready' && window.controlOverride?.controlId === controlId) return window;
  throw new DeviceControlRefusal(
    'CONTROL_NOT_HELD',
    `window ${windowId} is no longer under this control session.`,
  );
}

export async function beginControlOverride(
  ctx: RegistryContext,
  windowId: string,
  override: DeviceControlOverride,
): Promise<RuntimeCapabilityWindow> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const window = windowById(snapshot, windowId);
    if (window?.state !== 'ready' || window.handoffEpoch !== override.handoffEpoch) {
      throw new DeviceControlRefusal(
        'STALE_CONTROL_EPOCH',
        `window ${windowId} changed before control could be taken.`,
      );
    }
    if (window.controlOverride) {
      throw new DeviceControlRefusal(
        'DEVICE_FENCED_FOR_HUMAN',
        'another control session holds this device.',
      );
    }
    window.controlOverride = structuredClone(override);
    window.updatedAt = ctx.timestamp();
    await ctx.persist(snapshot);
    return window;
  });
}

export async function holdControlOverride(
  ctx: RegistryContext,
  windowId: string,
  controlId: string,
): Promise<void> {
  await ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const window = controlledWindow(snapshot, windowId, controlId);
    window.controlOverride!.fence = 'held';
    await ctx.persist(snapshot);
  });
}

/** Idempotent. A window that already left `ready` only loses the record; its epoch moved on. */
export async function endControlOverride(
  ctx: RegistryContext,
  windowId: string,
  controlId: string,
): Promise<void> {
  await ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const window = windowById(snapshot, windowId);
    if (window?.controlOverride?.controlId !== controlId) return;
    delete window.controlOverride;
    advanceWindowEpoch(snapshot, window, ctx.timestamp());
    await ctx.persist(snapshot);
  });
}

export interface InstallInWindowParams {
  windowId: string;
  controlId: string;
  install: () => Promise<LegOutcome>;
}

/** The window under its new epoch and receipt. Anything that fails leaves the device quarantined. */
export async function installInControlledWindow(
  ctx: RegistryContext,
  params: InstallInWindowParams,
): Promise<RuntimeCapabilityWindow> {
  return ctx.mutate(async () => {
    const snapshot = ctx.options.store.copyForWrite();
    const window = controlledWindow(snapshot, params.windowId, params.controlId);
    const catalog = await ctx.options.catalogForSlot(window.slotId);
    const binding = catalog.sharedDevice;
    if (binding?.device.physicalId !== window.physicalId) {
      throw new DeviceControlRefusal(
        'CONTROL_WINDOW_REQUIRED',
        `${window.slotId} no longer borrows ${window.physicalId}.`,
      );
    }
    const outcome = await reinstallInWindow(ctx, snapshot, binding, window, params.install);
    if (!outcome.ok) {
      // Without its window the lease would still read acquired, and reuse would skip admission.
      await rollbackLeases(ctx, snapshot, catalog, [...window.leaseIds]);
      await ctx.persist(snapshot);
      throw new DeviceControlRefusal('DEVICE_QUARANTINED', `${outcome.reason}.`);
    }
    window.controlOverride!.handoffEpoch = window.handoffEpoch;
    await ctx.persist(snapshot);
    return window;
  });
}
