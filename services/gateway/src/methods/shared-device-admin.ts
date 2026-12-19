import {
  type Principal,
  type RuntimeCapabilityRetryCleanParams,
  type RuntimeCapabilityRetryCleanResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { controlOfDevice, endControl } from '../device-control/control-sessions.js';
import { requiredText } from '../device-control/takeover.js';
import {
  assertExpectedHandoff,
  type RetryCleanParams,
} from '../runtime-capabilities/registry/shared-device-admin.js';
import { getRuntimeCapabilityRegistry } from '../runtime-capabilities/registry-handle.js';
import type { PrincipalGenerationLookup } from '../runtime-capabilities/shared-devices/authority.js';
import { latestHandoff, windowById } from '../runtime-capabilities/shared-devices/windows.js';

/**
 * ADR-080 B5.3 `retry-clean` over RPC. The whole outgoing cleanup runs again; a device that still
 * does not prove clean stays quarantined, and the reason is returned instead of a false success.
 */
export async function runtimeCapabilityRetryClean(
  params: RuntimeCapabilityRetryCleanParams,
  principal: Principal,
  currentGeneration: PrincipalGenerationLookup,
  expected?: RetryCleanParams['expected'],
): Promise<RuntimeCapabilityRetryCleanResult> {
  const physicalId = requiredText(params?.physicalId, 'physicalId');
  const askedSlot = requiredText(params?.slotId, 'slotId');
  const registry = getRuntimeCapabilityRegistry();
  const before = await registry.snapshot();
  const handoff = latestHandoff(before, physicalId);
  assertExpectedHandoff(handoff, expected);
  if (handoff?.state !== 'quarantined') {
    throw new GatewayMethodError('NOT_QUARANTINED', `${physicalId} is not quarantined`);
  }
  // The cleanup runs in the context of the slot whose window left the device dirty.
  const window = windowById(before, handoff.toWindowId ?? handoff.fromWindowId ?? '');
  const held = controlOfDevice(physicalId);
  if (held) await endControl(held, 'stale-target');
  const outcome = await registry.retryCleanSharedDevice({
    slotId: window?.slotId ?? askedSlot,
    physicalId,
    actor: { kind: 'principal', principal },
    currentGeneration,
    ...(expected ? { expected } : {}),
  });
  const after = latestHandoff(await registry.snapshot(), physicalId);
  return outcome === 'clean'
    ? { outcome }
    : { outcome, reason: after?.quarantine?.reason ?? 'the cleanup did not finish' };
}
