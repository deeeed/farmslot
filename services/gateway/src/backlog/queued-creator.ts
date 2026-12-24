import type { QueueItem } from '@farmslot/protocol';

import type { GatewayAuthRuntime } from '../security/auth.js';
import { authorizeQueuedOriginator } from '../security/authorization.js';
import { runWithSessionOriginator, type WorkOriginator } from '../security/work-originator.js';

let authRuntime: GatewayAuthRuntime | undefined;

/** The gateway's auth runtime, so queue preflight authorizes a stored originator at fire time. */
export function setQueuedCreatorAuthorizer(runtime: GatewayAuthRuntime | undefined): void {
  authRuntime = runtime;
}

/**
 * Why an item waits: its creator has no authority right now because of their GitHub membership.
 * That can come back, so the item is held where a permanent loss of authority would cancel it.
 */
export function queuedCreatorPause(originator: WorkOriginator | undefined): string | undefined {
  if (!authRuntime || originator?.kind !== 'principal') return undefined;
  const { principalId, principalGeneration } = originator;
  const creator = authRuntime.resolver.resolvePrincipalId(principalId, principalGeneration);
  if (creator.ok) return undefined;
  if (creator.reason === 'suspended')
    return `Paused: ${principalId} is not an active member of the GitHub organization.`;
  return creator.reason === 'membership_unverified'
    ? `Paused: GitHub has not confirmed ${principalId}'s membership for 24 hours.`
    : undefined;
}

/**
 * Source planning for a queued item as run creation will do it: under its authorized stored
 * creator, with its stored delegation and PR work, not the dispatcher's system context. Creation
 * still re-authorizes the creator at its safety tier and holds the claim before the durable write.
 */
export async function queuedCreatorSourcePlanning(
  item: Pick<QueueItem, 'project' | 'ticketOrPr' | 'delegatedOwnerPrincipalId' | 'prWork'>,
  originator: WorkOriginator | undefined,
) {
  const runtime = await import('../sources/runtime.js');
  const trusted = {
    ...(item.delegatedOwnerPrincipalId
      ? { reviewDelegation: { ownerId: item.delegatedOwnerPrincipalId } }
      : {}),
    prWork: item.prWork,
  };
  const withSourceRequestPlanning: typeof runtime.withSourceRequestPlanning = (
    params,
    purpose,
    read,
  ) => {
    const plan = () => runtime.withSourceRequestPlanning(params, purpose, read, trusted);
    // Without Sources nothing is planned here; creation keeps its own checks.
    if (!runtime.sourceAuthority() || !authRuntime) return plan();
    const label = `${item.project}/${item.ticketOrPr}`;
    const creator = authorizeQueuedOriginator(authRuntime, originator, label, undefined);
    return runWithSessionOriginator(creator, plan);
  };
  return {
    queuedSourceCreationRequest: runtime.queuedSourceCreationRequest,
    withSourceRequestPlanning,
  };
}
