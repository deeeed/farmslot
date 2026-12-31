import type { RuntimeCapabilityProviderActionRef } from '@farmslot/protocol';

import { runNodeToolAction } from '../computer-use/provider-action.js';
import { executeResourceControl, probeResourceStatus } from '../fleet/resource-manager.js';
import {
  deviceIdentityOnly,
  deviceTargetExtraVars,
} from '../runtime-capabilities/device-target.js';
import type { RuntimeCapabilityActionResult } from '../runtime-capabilities/registry.js';

import { resourceHealth } from './resource.js';
import { slotActionRun } from './slot-actions.js';

function normalizeActionId(
  ref: Extract<RuntimeCapabilityProviderActionRef, { kind: 'slot-action' }>,
): string {
  if (ref.actionId.startsWith('slot:') || ref.actionId.startsWith('resource:')) return ref.actionId;
  const [resourceId, actionId] = ref.actionId.split('.', 2);
  return actionId ? `resource:${resourceId}:${actionId}` : `slot:${ref.actionId}`;
}

/**
 * Run one provider action for a lease.
 *
 * The lease's acquire parameters are what make a re-target real (ADR-054 item
 * 3): the device-identity subset becomes hook template variables that take
 * precedence over the slot's configured resource fields, so `{{simulator}}`,
 * `{{avd}}` and `{{adb_serial}}` resolve to the leased device. A value that
 * cannot be safely substituted into a project hook command is refused here
 * rather than escaped — see `deviceTargetExtraVars`.
 */
export async function runProviderAction(
  slotId: string,
  ref: RuntimeCapabilityProviderActionRef,
  parameters: Record<string, unknown>,
  declaredParameters: readonly string[],
  ownerRunId?: string,
): Promise<RuntimeCapabilityActionResult> {
  if (ref.kind === 'node-tool') return runNodeToolAction(slotId, ref, ownerRunId);
  const target = deviceTargetExtraVars(parameters, declaredParameters);
  if (!target.ok) return { ok: false, detail: target.reason };
  const extraVars = target.value;
  if (ref.kind === 'slot-action') {
    // `true`: the lease's own provider step, which may drive its shared device.
    const result = await slotActionRun(
      { slotId, actionId: normalizeActionId(ref) },
      extraVars,
      true,
    );
    return { ok: result.ok, ...(result.detail ? { detail: result.detail } : {}) };
  }
  if (ref.action === 'health') {
    // With no device override the slot-wide poll stays the health read: it also
    // refreshes the resource cache every client renders from. A re-targeted
    // lease cannot use it — that poll answers for the slot's CONFIGURED device —
    // so it probes the leased device directly instead.
    // Gated on a DEVICE key, not on any extraVars: a parameter set carrying only
    // `platform` resolves to the slot's own device, so the slot-wide poll is
    // still the right read and still refreshes the cache clients render from.
    if (extraVars && deviceIdentityOnly(extraVars)) {
      // Same derivation as the poll below — `probeResourceStatus` is where that
      // rule lives — so a re-targeted lease cannot be called healthy where the
      // default path would report the resource unknown or stopped.
      const probe = await probeResourceStatus(slotId, ref.resourceId, extraVars);
      return {
        ok: probe.status === 'running',
        ...(probe.status === 'error' ? { unavailable: true } : {}),
        detail: `${ref.resourceId} is ${probe.status}${probe.detail ? `: ${probe.detail}` : ''}`,
      };
    }
    const result = await resourceHealth({ slotId });
    const resource = result.resources.find((candidate) => candidate.id === ref.resourceId);
    if (!resource) return { ok: false, detail: `Resource '${ref.resourceId}' is unavailable` };
    return {
      ok: resource.status === 'running',
      ...(resource.status === 'error' ? { unavailable: true } : {}),
      detail: `${ref.resourceId} is ${resource.status}`,
    };
  }
  return executeResourceControl(slotId, ref.resourceId, ref.action, extraVars, ownerRunId, {
    capabilityDispatch: true,
  });
}
