// What keeps a slot in use when no agent works on it: its capability leases and running recipe.
import { activeReruns, UNCONFIRMED_RECIPE_CLOSEOUT } from '../methods/recipe-active-runs.js';
import { getRuntimeCapabilityRegistry } from '../methods/runtime-capabilities.js';
import { claimsDevice } from '../runtime-capabilities/device-target.js';

/** Whether a capability lease keeps `resourceId`, or any resource of the slot when omitted. */
export async function capabilityRetains(slotId: string, resourceId?: string): Promise<boolean> {
  const status = await getRuntimeCapabilityRegistry().settledStatus(slotId);
  return status.leases.some((lease) => {
    if (lease.state === 'released' && !lease.keepWarmUntil && !lease.providerCleanupDeferred)
      return false;
    if (resourceId === undefined) return true;
    const entry = status.catalog.find((entry) => entry.id === lease.capabilityId);
    if (!entry) return true; // A removed provider with surviving ownership is still protected.
    if (entry.affectedResources)
      return entry.affectedResources.some((claim) => claim.resourceId === resourceId);
    const actions = Object.values(entry.actions);
    // Legacy slot actions have no declared resource mapping; guessing could stop another owner.
    return actions.some(
      (action) =>
        action.kind === 'slot-action' ||
        (action.kind === 'resource' && action.resourceId === resourceId),
    );
  });
}

/** Why the slot's recipe counts as running, until its process closeout is confirmed. */
export function recipeActivity(slotId: string): string | null {
  return activeReruns.has(slotId) ? 'recipe running' : null;
}

/**
 * Why the slot is in use although its worker may be gone, or null. A held device lease counts for
 * the whole slot: a recipe driving a phone needs the dev server, which the lease does not name.
 * A queued lease holds nothing yet, and a failed one would keep the slot busy for good.
 */
export async function slotActivity(slotId: string, heldReason: unknown): Promise<string | null> {
  // After a gateway restart only the slot row still names a recipe that may be running.
  if (typeof heldReason === 'string' && heldReason.startsWith(UNCONFIRMED_RECIPE_CLOSEOUT))
    return 'recipe closeout unconfirmed';
  const { catalog, leases } = await getRuntimeCapabilityRegistry().settledStatus(slotId);
  const devices = new Set(catalog.filter(claimsDevice).map(({ id }) => id));
  const held = leases.find(
    ({ capabilityId, state }) =>
      devices.has(capabilityId) && ['acquiring', 'acquired', 'releasing'].includes(state),
  );
  if (held) return `device lease ${held.capabilityId} ${held.state}`;
  // Read last, so a recipe admitted during the lease read counts too.
  return recipeActivity(slotId);
}
