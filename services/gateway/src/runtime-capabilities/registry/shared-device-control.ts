import {
  type DeviceControlOverride,
  DeviceControlRefusal,
  type RuntimeCapabilityWindow,
} from '@farmslot/protocol';

import type { LegOutcome } from '../shared-devices/handoff.js';
import {
  finishReinstall,
  prepareReinstall,
  reserveReinstall,
  type SharedDeviceHookContext,
} from '../shared-devices/registry-hooks.js';
import {
  advanceWindowEpoch,
  latestHandoff,
  quarantineHandoff,
  windowById,
} from '../shared-devices/windows.js';
import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import type { RegistryContext } from './core.js';
import type { DeviceLock } from './device-locks.js';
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
  const locked = () => ctx.deviceLocks.ofWindow(windowId);
  await ctx.mutateWhenFree(locked, async () => {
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

/** The holder's side of the registry: legs run on a private draft that writes only their device. */
function deviceScope(
  ctx: RegistryContext,
  lock: DeviceLock,
  draft: RuntimeCapabilityStoreSnapshot,
): SharedDeviceHookContext {
  return {
    sharedDevices: ctx.sharedDevices,
    timestamp: () => ctx.timestamp(),
    windowId: () => ctx.windowId(),
    isDeviceTaken: (physicalId) => ctx.isDeviceTaken(physicalId),
    persist: () => ctx.persistDevice(lock, draft),
  };
}

/** Under the registry lock: the window is checked once nothing else can be using its device. */
async function reserveInstall(ctx: RegistryContext, params: InstallInWindowParams) {
  const draft = ctx.options.store.copyForWrite();
  const window = controlledWindow(draft, params.windowId, params.controlId);
  const { catalog, binding } = await bindingOfWindow(ctx, window);
  const outgoing = reserveReinstall(ctx, draft, binding, window);
  return { draft, window, catalog, binding, outgoing };
}

/** Under the registry lock: the device's records are the registry's again, then `settle` ends it. */
async function settleInstall<T>(
  ctx: RegistryContext,
  lock: DeviceLock,
  windowId: string,
  settle: (snapshot: RuntimeCapabilityStoreSnapshot, window: RuntimeCapabilityWindow) => Promise<T>,
): Promise<T> {
  return ctx.mutate(async () => {
    lock.records = undefined;
    const snapshot = ctx.options.store.copyForWrite();
    const window = windowById(snapshot, windowId);
    if (!window) throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'the device window is gone.');
    return settle(snapshot, window);
  });
}

async function installedOutcome(install: () => Promise<LegOutcome>): Promise<LegOutcome> {
  try {
    return await install();
  } catch (error) {
    // The node went away mid-install: nobody can say what is on the device now.
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `unconfirmed: ${detail}` };
  }
}

/** The checks after the build, on the window as it was committed before it. */
async function readmitWindow(
  ctx: RegistryContext,
  lock: DeviceLock,
  windowId: string,
  installed: LegOutcome,
) {
  const draft = ctx.options.store.copyForWrite();
  const window = windowById(draft, windowId);
  if (!window) throw new DeviceControlRefusal('CONTROL_NOT_HELD', 'the device window is gone.');
  let found: Awaited<ReturnType<typeof bindingOfWindow>>;
  try {
    found = await bindingOfWindow(ctx, window);
  } catch (error) {
    // The slot's config broke meanwhile: nothing can prove the device, so nobody else gets it.
    const handoff = latestHandoff(draft, window.physicalId);
    const detail = error instanceof Error ? error.message : String(error);
    if (handoff) {
      quarantineHandoff(draft, handoff, `install-build: ${detail}`, ctx.timestamp());
      await ctx.persistDevice(lock, draft);
    }
    throw error;
  }
  const { catalog, binding } = found;
  const scope = deviceScope(ctx, lock, draft);
  return { catalog, outcome: await finishReinstall(scope, draft, binding, window, installed) };
}

async function installUnderLock(
  ctx: RegistryContext,
  lock: DeviceLock,
  params: InstallInWindowParams,
): Promise<RuntimeCapabilityWindow> {
  const { windowId } = params;
  const held = await ctx.mutate(() => reserveInstall(ctx, params));
  const { draft, window, binding, outgoing } = held;
  const scope = deviceScope(ctx, lock, draft);
  let outcome = await prepareReinstall(scope, draft, binding, window, outgoing);
  let { catalog } = held;
  if (outcome.ok) {
    const installed = await installedOutcome(params.install);
    ({ catalog, outcome } = await readmitWindow(ctx, lock, windowId, installed));
  }
  return settleInstall(ctx, lock, windowId, async (snapshot, settled) => {
    if (!outcome.ok) return closeOut(ctx, snapshot, catalog, settled, outcome.reason);
    if (settled.controlOverride) settled.controlOverride.handoffEpoch = settled.handoffEpoch;
    await ctx.persist(snapshot);
    return settled;
  });
}

/**
 * The window under its new epoch and receipt. The device's own lock is held throughout; the
 * registry lock only to reserve the window and to settle the result, so neither the cleanup, the
 * install nor the checks after it delay another device. Anything that fails, or cannot be
 * confirmed, leaves the device quarantined.
 */
export async function installInControlledWindow(
  ctx: RegistryContext,
  params: InstallInWindowParams,
): Promise<RuntimeCapabilityWindow> {
  await ctx.initialize();
  const { windowId, controlId } = params;
  if (ctx.deviceLocks.ofWindow(windowId)) throw installRunning();
  const { physicalId } = controlledWindow(ctx.options.store.snapshot(), windowId, controlId);
  const taken = ctx.deviceLocks.tryLock(physicalId, windowId);
  if (!taken) throw installRunning();
  const { lock, free } = taken;
  try {
    return await installUnderLock(ctx, lock, params);
  } finally {
    // A failed write left the holder's records in force. Dropped any earlier, a registry draft from
    // before the install could still be written and read `ready` over a half-cleaned device.
    if (lock.records) {
      await ctx.mutate(async () => {
        lock.records = undefined;
      });
    }
    free();
  }
}

function installRunning(): DeviceControlRefusal {
  return new DeviceControlRefusal('INPUT_UNAVAILABLE', 'a build is being installed.');
}
