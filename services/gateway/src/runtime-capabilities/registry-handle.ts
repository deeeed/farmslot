import type {
  RuntimeCapabilityAcquireParams,
  RuntimeCapabilityAcquireResult,
  RuntimeCapabilityListParams,
  RuntimeCapabilityListResult,
  RuntimeCapabilityReleaseParams,
  RuntimeCapabilityReleaseResult,
  RuntimeCapabilityStatusParams,
  RuntimeCapabilityStatusResult,
} from '@farmslot/protocol';

import { assertSlotNotFenced } from '../device-control/fence.js';

import type { RuntimeCapabilityRegistry } from './registry.js';

let activeRegistry: RuntimeCapabilityRegistry | null = null;

/**
 * Dependency-inverted handle for the live gateway RuntimeCapabilityRegistry.
 * Wired by `methods/runtime-capabilities.ts` at module load.
 */
export function registerRuntimeCapabilityRegistry(
  registry: RuntimeCapabilityRegistry | null,
): void {
  activeRegistry = registry;
}

export function getRuntimeCapabilityRegistryIfRegistered(): RuntimeCapabilityRegistry | null {
  return activeRegistry;
}

export function getRuntimeCapabilityRegistry(): RuntimeCapabilityRegistry {
  if (!activeRegistry) {
    throw new Error(
      'RuntimeCapabilityRegistry is not registered; ensure gateway runtime-capabilities are initialized',
    );
  }
  return activeRegistry;
}

export async function runtimeCapabilityList(
  params: RuntimeCapabilityListParams,
): Promise<RuntimeCapabilityListResult> {
  return getRuntimeCapabilityRegistry().list(params.slotId);
}

export async function runtimeCapabilityAcquire(
  params: RuntimeCapabilityAcquireParams,
): Promise<RuntimeCapabilityAcquireResult> {
  assertSlotNotFenced(params.slotId);
  return getRuntimeCapabilityRegistry().acquire(params);
}

export async function runtimeCapabilityRelease(
  params: RuntimeCapabilityReleaseParams,
): Promise<RuntimeCapabilityReleaseResult> {
  return getRuntimeCapabilityRegistry().release(params);
}

export async function runtimeCapabilityStatus(
  params: RuntimeCapabilityStatusParams,
): Promise<RuntimeCapabilityStatusResult> {
  return getRuntimeCapabilityRegistry().status(params);
}
