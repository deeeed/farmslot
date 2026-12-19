import type { RuntimeCapabilityStoreSnapshot } from '../store.js';
import { type RuntimeCapabilityStoreV2Records, takeDeviceRecords } from '../store-v2.js';

export interface DeviceLock {
  readonly physicalId: string;
  readonly windowId: string;
  /** Settled once the device is free again. Never rejects. */
  readonly freed: Promise<void>;
  /** The device's own records while its holder writes them outside the registry lock. */
  records?: RuntimeCapabilityStoreV2Records;
}

/**
 * One lock per shared device, held across a controlled install: the cleanup before the build, the
 * build, and the checks that admit the window again. The registry lock stays free for other devices.
 *
 * - Order: the device first, then the registry. Code holding the registry lock never waits for a
 *   device; it leaves the registry lock, waits for `freed`, and starts over.
 * - Other work starts on a device only under the registry lock with that device's lock free. An
 *   install that takes the device lock meanwhile waits for it, then checks its window again.
 * - The holder owns the device's windows, handoffs and epoch. Every store write takes them from
 *   `records`, which is dropped only under the registry lock: no registry draft copied before the
 *   holder's last write can still be written after it.
 */
export class DeviceLocks {
  private readonly held = new Map<string, DeviceLock>();

  /** Undefined when the device is already locked. */
  tryLock(
    physicalId: string,
    windowId: string,
  ): { lock: DeviceLock; free: () => void } | undefined {
    if (this.held.has(physicalId)) return undefined;
    let settle!: () => void;
    const freed = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const lock: DeviceLock = { physicalId, windowId, freed };
    this.held.set(physicalId, lock);
    return {
      lock,
      free: () => {
        this.held.delete(physicalId);
        settle();
      },
    };
  }

  of(physicalId: string): DeviceLock | undefined {
    return this.held.get(physicalId);
  }

  ofWindow(windowId: string): DeviceLock | undefined {
    return [...this.held.values()].find((lock) => lock.windowId === windowId);
  }

  /** The lock on a device that one of these leases holds. */
  underLeases(
    snapshot: RuntimeCapabilityStoreSnapshot,
    holds: (leaseId: string) => boolean,
  ): DeviceLock | undefined {
    if (this.held.size === 0) return undefined;
    const window = snapshot.windows?.find(
      (candidate) => this.ofWindow(candidate.id) && candidate.leaseIds.some(holds),
    );
    return window && this.ofWindow(window.id);
  }

  /** Every registry write keeps what the lock holders wrote about their devices. */
  overlay(snapshot: RuntimeCapabilityStoreSnapshot): void {
    for (const { physicalId, records } of this.held.values()) {
      if (records) takeDeviceRecords(snapshot, records, physicalId);
    }
  }
}
