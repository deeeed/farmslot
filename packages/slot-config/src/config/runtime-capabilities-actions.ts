import {
  COMPUTER_USE_CLAIM_ID,
  isRuntimeCapabilityClaimScope,
  RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS,
  RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS,
  type RuntimeCapabilityAffectedOwnership,
  type RuntimeCapabilityAffectedReleaseEffect,
} from '@farmslot/protocol';

import type {
  RawRuntimeCapabilityActionRef,
  RawRuntimeCapabilityAffectedResource,
  RawRuntimeCapabilityCostResource,
  RawRuntimeCapabilityProvider,
} from './project-runtime-types.js';
import type { RawProjectJson } from './project-types.js';
import { isPlainObject } from './validation-helpers.js';

export function validateCapabilityActionRef(
  ref: RawRuntimeCapabilityActionRef | undefined,
  field: string,
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (!isPlainObject(ref)) {
    throw new Error(`${projectConfig}: ${field} must be an action reference`);
  }
  if (ref.kind === 'resource') {
    const resourceId = ref.resource_id;
    const action = ref.action;
    if (typeof resourceId !== 'string' || !projectJson.resources?.[resourceId]) {
      throw new Error(`${projectConfig}: ${field}.resource_id must name an existing resource`);
    }
    if (!['boot', 'health', 'shutdown', 'relaunch'].includes(String(action))) {
      throw new Error(`${projectConfig}: ${field}.action is invalid`);
    }
    const resource = projectJson.resources[resourceId];
    const hasAction =
      action === 'health'
        ? Boolean(resource.hooks?.health || resource.watch)
        : Boolean(resource.hooks?.[action as 'boot' | 'shutdown' | 'relaunch']);
    if (!hasAction) {
      throw new Error(
        `${projectConfig}: ${field} references missing resource action ${resourceId}.${action}`,
      );
    }
    return;
  }
  if (ref.kind === 'slot-action') {
    const actionId = ref.action_id;
    if (typeof actionId !== 'string' || !actionId.trim()) {
      throw new Error(`${projectConfig}: ${field}.action_id must be a non-empty string`);
    }
    const [resourceId, nestedActionId] = actionId.split('.', 2);
    const exists =
      Boolean(projectJson.slot_actions?.[actionId]) ||
      Boolean(nestedActionId && projectJson.resources?.[resourceId]?.actions?.[nestedActionId]);
    if (!exists) {
      throw new Error(`${projectConfig}: ${field}.action_id must name an existing slot action`);
    }
    return;
  }
  if (ref.kind === 'node-tool') {
    if (ref.tool !== COMPUTER_USE_CLAIM_ID) {
      throw new Error(`${projectConfig}: ${field}.tool must be ${COMPUTER_USE_CLAIM_ID}`);
    }
    const profiles = projectJson.computer_use;
    if (
      typeof ref.profile !== 'string' ||
      !isPlainObject(profiles) ||
      !Object.hasOwn(profiles, ref.profile)
    ) {
      throw new Error(`${projectConfig}: ${field}.profile must name a computer_use profile`);
    }
    return;
  }
  throw new Error(`${projectConfig}: ${field}.kind must be resource, slot-action, or node-tool`);
}

const NODE_TOOL_ACTIONS = { acquire: 'start', health: 'status', release: 'stop' } as const;

/**
 * A computer-use provider drives the Mac's one real screen, so its three actions belong
 * together, it holds the machine exclusively, and it never stays warm after release.
 */
export function validateNodeToolProvider(
  provider: RawRuntimeCapabilityProvider,
  field: string,
  projectConfig: string,
): void {
  const refs = Object.keys(NODE_TOOL_ACTIONS).map(
    (slot) => [slot, provider.actions?.[slot as keyof typeof NODE_TOOL_ACTIONS]] as const,
  );
  if (!refs.some(([, ref]) => ref?.kind === 'node-tool')) return;
  const profiles = new Set<unknown>();
  for (const [slot, ref] of refs) {
    const action = NODE_TOOL_ACTIONS[slot as keyof typeof NODE_TOOL_ACTIONS];
    if (ref?.kind !== 'node-tool' || ref.action !== action) {
      throw new Error(`${projectConfig}: ${field}.actions.${slot} must be node-tool "${action}"`);
    }
    profiles.add(ref.profile);
  }
  if (profiles.size !== 1) {
    throw new Error(`${projectConfig}: ${field}.actions must use one computer_use profile`);
  }
  const claimed = provider.cost?.resources?.some(
    (resource) =>
      resource.id === COMPUTER_USE_CLAIM_ID &&
      resource.access === 'exclusive' &&
      resource.scope === 'machine' &&
      resource.binding === undefined,
  );
  if (!claimed) {
    throw new Error(
      `${projectConfig}: ${field}.cost.resources must claim "${COMPUTER_USE_CLAIM_ID}" with exclusive access, machine scope and no binding`,
    );
  }
  // A shared provider lets a second run join without asking the node, or a person, again.
  if (provider.share_policy !== 'exclusive') {
    throw new Error(`${projectConfig}: ${field}.share_policy must be exclusive`);
  }
  if (provider.keep_warm_ms) {
    throw new Error(`${projectConfig}: ${field}.keep_warm_ms must be absent or 0`);
  }
}

export function validateCapabilityCostResource(
  resource: RawRuntimeCapabilityCostResource | undefined,
  index: number,
  provider: RawRuntimeCapabilityProvider,
  field: string,
  projectConfig: string,
): void {
  const resField = `${field}.cost.resources.${index}`;
  if (!resource || typeof resource.id !== 'string' || !resource.id.trim()) {
    throw new Error(`${projectConfig}: ${resField}.id is required`);
  }
  if (!['exclusive', 'shared'].includes(String(resource.access))) {
    throw new Error(`${projectConfig}: ${resField}.access is invalid`);
  }
  if (
    resource.kind !== undefined &&
    !['port', 'device', 'process', 'service', 'other'].includes(String(resource.kind))
  ) {
    throw new Error(`${projectConfig}: ${resField}.kind is invalid`);
  }
  // Rejected rather than defaulted: a misspelled scope would silently narrow a
  // fleet-wide device back to its own slot, which is the failure scopes exist to prevent.
  if (resource.scope !== undefined && !isRuntimeCapabilityClaimScope(resource.scope)) {
    throw new Error(`${projectConfig}: ${resField}.scope must be slot, machine, or fleet`);
  }
  if (
    resource.capacity !== undefined &&
    (resource.access !== 'shared' ||
      !Number.isSafeInteger(resource.capacity) ||
      resource.capacity < 1)
  ) {
    throw new Error(
      `${projectConfig}: ${resField}.capacity must be a positive integer on a shared claim`,
    );
  }
  if (resource.binding !== undefined && resource.binding !== 'recording-target') {
    throw new Error(`${projectConfig}: ${resField}.binding must be recording-target`);
  }
  if (resource.binding !== 'recording-target') return;
  if (resource.access !== 'exclusive' || !['machine', 'fleet'].includes(String(resource.scope))) {
    throw new Error(
      `${projectConfig}: ${resField} recording-target binding requires exclusive access and explicit machine or fleet scope`,
    );
  }
  if (!isPlainObject(provider.parameters)) {
    throw new Error(
      `${projectConfig}: ${field}.parameters must declare a JSON Schema for recording-target binding`,
    );
  }
}

function validateCapabilityAffectedResource(
  claim: RawRuntimeCapabilityAffectedResource | undefined,
  claimField: string,
  seen: Set<string>,
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (!isPlainObject(claim)) {
    throw new Error(`${projectConfig}: ${claimField} must be an object`);
  }
  // Own properties only: a plain `in`/index check accepts `constructor`
  // and every other inherited key as if it named a real resource.
  if (
    typeof claim.resource_id !== 'string' ||
    !projectJson.resources ||
    !Object.hasOwn(projectJson.resources, claim.resource_id)
  ) {
    throw new Error(`${projectConfig}: ${claimField}.resource_id must name an existing resource`);
  }
  if (seen.has(claim.resource_id)) {
    throw new Error(`${projectConfig}: ${claimField}.resource_id is declared twice`);
  }
  seen.add(claim.resource_id);
  if (
    claim.ownership !== undefined &&
    !RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS.includes(
      claim.ownership as RuntimeCapabilityAffectedOwnership,
    )
  ) {
    throw new Error(
      `${projectConfig}: ${claimField}.ownership must be ${RUNTIME_CAPABILITY_AFFECTED_OWNERSHIPS.join(' or ')}`,
    );
  }
  if (
    claim.release_effect !== undefined &&
    !RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS.includes(
      claim.release_effect as RuntimeCapabilityAffectedReleaseEffect,
    )
  ) {
    throw new Error(
      `${projectConfig}: ${claimField}.release_effect must be ${RUNTIME_CAPABILITY_AFFECTED_RELEASE_EFFECTS.join(' or ')}`,
    );
  }
  // A claim states what machine parking will do, so the resource has to be able
  // to do it. `stop` means the park shuts it down and the restore boots it back,
  // which needs both hooks; `retain` touches neither but restore must still be
  // able to prove it stayed running.
  const claimed = projectJson.resources[claim.resource_id];
  const effect = claim.release_effect ?? 'stop';
  if (effect === 'stop' && !(claimed.hooks?.boot && claimed.hooks?.shutdown)) {
    throw new Error(
      `${projectConfig}: ${claimField} declares release_effect "stop" but resource '${claim.resource_id}' lacks boot and shutdown hooks`,
    );
  }
  // A watch does not substitute here: resource polling reports a resource
  // with no health hook as `unknown` whatever its watch says, so restore
  // could never prove a watch-only resource stayed running.
  if (effect === 'retain' && !claimed.hooks?.health) {
    throw new Error(
      `${projectConfig}: ${claimField} declares release_effect "retain" but resource '${claim.resource_id}' has no health hook to prove it stayed running`,
    );
  }
}

export function validateCapabilityAffectedResources(
  affectedResources: unknown,
  field: string,
  projectJson: RawProjectJson,
  projectConfig: string,
): void {
  if (affectedResources === undefined) return;
  if (!Array.isArray(affectedResources)) {
    throw new Error(`${projectConfig}: ${field}.affected_resources must be an array`);
  }
  const seen = new Set<string>();
  for (const [index, claim] of affectedResources.entries()) {
    validateCapabilityAffectedResource(
      claim as RawRuntimeCapabilityAffectedResource | undefined,
      `${field}.affected_resources.${index}`,
      seen,
      projectJson,
      projectConfig,
    );
  }
}
