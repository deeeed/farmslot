import {
  type DeviceControlOverride,
  DeviceControlRefusal,
  type RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import type { LegOutcome } from '../shared-devices/handoff.js';
import {
  closeReleasedSharedWindows,
  finishReinstall,
  prepareReinstall,
} from '../shared-devices/registry-hooks.js';
import {
  advanceWindowEpoch,
  latestHandoff,
  quarantineHandoff,
  windowById,
} from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import { drainClaimIds } from './claim-drain.js';
import type { RegistryContext } from './core.js';
import { holdsClaim } from './lease-predicates.js';
import { rollbackLeases } from './rollback.js';
import type { RuntimeCapabilityCatalogContext } from './types.js';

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

/**
 * Idempotent. A window that already left `ready` only loses the record; its epoch moved on. One
 * with an install under way waits for it: until then the device still belongs to the session.
 */
export async function endControlOverride(
  ctx: RegistryContext,
  windowId: string,
  controlId: string,
): Promise<void> {
  await ctx.windowInstalls.get(windowId);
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

async function bindingOfWindow(ctx: RegistryContext, window: RuntimeCapabilityWindow) {
  const catalog = await ctx.options.catalogForSlot(window.slotId);
  const binding = catalog.sharedDevice;
  if (binding?.device.physicalId === window.physicalId) return { catalog, binding };
  throw new DeviceControlRefusal(
    'CONTROL_WINDOW_REQUIRED',
    `${window.slotId} no longer borrows ${window.physicalId}.`,
  );
}

/** Without its window the lease would still read acquired, and reuse would skip admission. */
async function closeOut(
  ctx: RegistryContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  catalog: RuntimeCapabilityCatalogContext,
  window: RuntimeCapabilityWindow,
  reason: string,
): Promise<never> {
  await rollbackLeases(ctx, snapshot, catalog, [...window.leaseIds]);
  await ctx.persist(snapshot);
  throw new DeviceControlRefusal('DEVICE_QUARANTINED', `${reason}.`);
}

async function reserveInstall(ctx: RegistryContext, params: InstallInWindowParams): Promise<void> {
  const snapshot = ctx.options.store.copyForWrite();
  const window = controlledWindow(snapshot, params.windowId, params.controlId);
  const { catalog, binding } = await bindingOfWindow(ctx, window);
  const ready = await prepareReinstall(ctx, snapshot, binding, window);
  if (!ready.ok) await closeOut(ctx, snapshot, catalog, window, ready.reason);
  await ctx.persist(snapshot);
}

async function commitInstall(
  ctx: RegistryContext,
  params: InstallInWindowParams,
  installed: LegOutcome,
): Promise<RuntimeCapabilityWindow> {
  const snapshot = ctx.options.store.copyForWrite();
  const window = windowById(snapshot, params.windowId);
  if (!window) throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'the device window is gone.');
  let found: Awaited<ReturnType<typeof bindingOfWindow>>;
  try {
    found = await bindingOfWindow(ctx, window);
  } catch (error) {
    // The slot's config broke meanwhile: nothing can prove the device, so nobody else gets it.
    const handoff = latestHandoff(snapshot, window.physicalId);
    const detail = error instanceof Error ? error.message : String(error);
    if (handoff) {
      quarantineHandoff(snapshot, handoff, `install-build: ${detail}`, ctx.timestamp());
      await ctx.persist(snapshot);
    }
    throw error;
  }
  const { catalog, binding } = found;
  const outcome = await finishReinstall(ctx, snapshot, binding, window, installed);
  if (!outcome.ok) return closeOut(ctx, snapshot, catalog, window, outcome.reason);
  const held = snapshot.leases.some(
    (lease) => window.leaseIds.includes(lease.id) && holdsClaim(lease),
  );
  if (!held) {
    // Its run gave the device back meanwhile. What a release does happens now, before any waiter.
    await closeReleasedSharedWindows(ctx, snapshot, binding);
    if (latestHandoff(snapshot, window.physicalId)?.state === 'clean') {
      drainClaimIds(ctx, snapshot, [window.physicalId]);
    }
    await ctx.persist(snapshot);
    throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'the run released the device.');
  }
  if (window.controlOverride) window.controlOverride.handoffEpoch = window.handoffEpoch;
  await ctx.persist(snapshot);
  return window;
}

/**
 * The window under its new epoch and receipt. The reservation is durable before the install and
 * checked again after it; the install itself, minutes long, holds no lock another device needs.
 * Anything that fails, or cannot be confirmed, leaves the device quarantined.
 */
export async function installInControlledWindow(
  ctx: RegistryContext,
  params: InstallInWindowParams,
): Promise<RuntimeCapabilityWindow> {
  let settled!: () => void;
  const owned = new Promise<void>((resolve) => {
    settled = resolve;
  });
  if (ctx.isInstalling(params.windowId)) {
    throw new DeviceControlRefusal('INPUT_UNAVAILABLE', 'a build is being installed.');
  }
  ctx.windowInstalls.set(params.windowId, owned);
  try {
    await ctx.mutate(() => reserveInstall(ctx, params));
    let installed: LegOutcome;
    try {
      installed = await params.install();
    } catch (error) {
      // The node went away mid-install: nobody can say what is on the device now.
      const detail = error instanceof Error ? error.message : String(error);
      installed = { ok: false, reason: `unconfirmed: ${detail}` };
    }
    return await ctx.mutate(async () => {
      // Committed by this mutation, so what it closes or drains is no longer the install's.
      ctx.windowInstalls.delete(params.windowId);
      return commitInstall(ctx, params, installed);
    });
  } finally {
    ctx.windowInstalls.delete(params.windowId);
    settled();
  }
}
