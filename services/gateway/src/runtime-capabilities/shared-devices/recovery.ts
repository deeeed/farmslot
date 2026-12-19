import type { RuntimeCapabilityHandoff } from '@farmslot/protocol';

import type { RuntimeCapabilityStoreSnapshot } from '../store.js';

import {
  closeReleasedSharedWindows,
  type SharedDeviceCatalogBinding,
  type SharedDeviceHookContext,
} from './registry-hooks.js';
import {
  advanceWindowEpoch,
  closeWindow,
  latestHandoff,
  quarantineHandoff,
  windowById,
} from './windows.js';

/**
 * ADR-080 B5.2 restart rules (Lean V1). Resume only a provable, idempotent
 * continuation; quarantine anything whose device effects are unknown.
 *
 * - An incoming leg with nothing started never touched the device: its window
 *   is closed and the device stays clean.
 * - An incoming leg that started anything may have installed the borrower's
 *   build: quarantine. A window is never `ready` without its durable receipt.
 * - An outgoing leg is cleanup, and every cleanup step is idempotent: it is
 *   re-run from the top under the same binding. A device is never released
 *   dirty; it is clean only with the outgoing receipt.
 */
function reconcileIncoming(
  snapshot: RuntimeCapabilityStoreSnapshot,
  handoff: RuntimeCapabilityHandoff,
  now: string,
): void {
  const leg = handoff.incoming;
  if (!leg || leg.receipt) return;
  const window = handoff.toWindowId ? windowById(snapshot, handoff.toWindowId) : undefined;
  if (leg.completedSteps.length === 0 && !leg.inFlightStep) {
    handoff.state = 'clean';
    handoff.updatedAt = now;
    if (window) closeWindow(window, 'gateway restarted before admission touched the device', now);
    return;
  }
  quarantineHandoff(
    snapshot,
    handoff,
    `gateway restarted during incoming admission at ${leg.inFlightStep ?? leg.completedSteps.at(-1)}; device effects unknown`,
    now,
  );
}

/** ADR-081 §4.4: no control session survives its gateway, so no durable override may either. */
function endInterruptedControl(snapshot: RuntimeCapabilityStoreSnapshot, now: string): void {
  for (const window of snapshot.windows ?? []) {
    if (!window.controlOverride) continue;
    delete window.controlOverride;
    advanceWindowEpoch(snapshot, window, now);
  }
}

export async function recoverSharedDevices(
  ctx: SharedDeviceHookContext,
  snapshot: RuntimeCapabilityStoreSnapshot,
  bindingForSlot: (slotId: string) => Promise<SharedDeviceCatalogBinding | undefined>,
  /** False when only some slots reconnected: this gateway's control sessions are still live. */
  afterRestart = true,
): Promise<string[]> {
  const now = ctx.timestamp();
  if (afterRestart) endInterruptedControl(snapshot, now);
  const physicalIds = new Set((snapshot.handoffs ?? []).map((handoff) => handoff.physicalId));
  for (const window of snapshot.windows ?? []) physicalIds.add(window.physicalId);
  const drain: string[] = [];
  for (const physicalId of physicalIds) {
    const handoff = latestHandoff(snapshot, physicalId);
    // Another node's reconnect says nothing about an install this gateway is still waiting for.
    if (handoff?.toWindowId && ctx.isInstalling(handoff.toWindowId)) continue;
    if (handoff?.state === 'incoming') reconcileIncoming(snapshot, handoff, now);
    const slotId =
      (snapshot.windows ?? []).find(
        (window) => window.physicalId === physicalId && window.state !== 'closed',
      )?.slotId ??
      (handoff?.fromWindowId ? windowById(snapshot, handoff.fromWindowId)?.slotId : undefined);
    if (!slotId) continue;
    let binding: SharedDeviceCatalogBinding | undefined;
    try {
      binding = await bindingForSlot(slotId);
    } catch (error) {
      // A slot whose config no longer loads keeps its device fenced (the drain
      // refuses an unfinished handoff), which is the safe side; report it.
      console.warn(
        `[shared-devices] recovery cannot load ${slotId} for ${physicalId}: ${(error as Error).message}`,
      );
      continue;
    }
    if (binding?.device.physicalId !== physicalId) continue;
    // Restarts the outgoing leg of a closing window, and opens one for a
    // window whose leases recovery already let go.
    await closeReleasedSharedWindows(ctx, snapshot, binding);
    if (latestHandoff(snapshot, physicalId)?.state === 'clean') drain.push(physicalId);
  }
  return drain;
}
