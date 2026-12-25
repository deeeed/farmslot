import path from 'node:path';

import { isPrivacyTier, Methods, type PrivacyTier } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus, loadPoolConfigs, loadProjectConfigs } from '../fleet/state.js';

function isSameOrChildPath(candidate: string, root: string): boolean {
  const normRoot = path.resolve(root);
  const normCandidate = path.resolve(candidate);
  if (normCandidate === normRoot) return true;
  const rel = path.relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve the project `privacy_tier` governing a session's workspace, when that workspace
 * matches a configured project's slot or worktree root on the session's execution node.
 * Fails closed if project/fleet configuration cannot be read so restrictions are never dropped.
 */
async function resolveWorkspacePrivacyTier(
  sessionCwd: string,
  executionNodeId: string,
): Promise<PrivacyTier | undefined> {
  let fleet: Awaited<ReturnType<typeof loadFleetStatus>>;
  let projects: Awaited<ReturnType<typeof loadProjectConfigs>>;
  let pools: Awaited<ReturnType<typeof loadPoolConfigs>>;
  try {
    [fleet, projects, pools] = await Promise.all([
      loadFleetStatus(false, true),
      loadProjectConfigs(true),
      loadPoolConfigs(),
    ]);
  } catch (err) {
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      `Unable to verify workspace privacy tier: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const byProject = new Map(projects.map((project) => [project.name, project]));
  const hostByMachine = new Map(pools.map((pool) => [pool.machine, pool.host]));

  const matchedSlot = fleet.slots.find((slot) => {
    const sameNode =
      executionNodeId === 'local'
        ? isLocal(hostByMachine.get(slot.machine), slot.machine)
        : slot.machine === executionNodeId;
    if (!sameNode) return false;
    const slotRoot = slot.repo?.trim();
    return Boolean(slotRoot) && isSameOrChildPath(sessionCwd, slotRoot!);
  });
  if (matchedSlot) {
    const tier = byProject.get(matchedSlot.project)?.privacyTier;
    if (tier) return tier;
  }

  for (const project of projects) {
    if (
      project.privacyTier &&
      project.worktreeBase &&
      isSameOrChildPath(sessionCwd, project.worktreeBase)
    ) {
      return project.privacyTier;
    }
  }
  return undefined;
}

/**
 * Enforce BOTH any caller-declared `privacyTier` and the workspace project's configured
 * `privacy_tier` before forwarding `native.session.switchProfile` to the execution node.
 * `personal` and `employer` are mutually exclusive; only `local` narrows either tier.
 */
export async function withSwitchProfilePrivacyTier(
  method: string,
  params: Record<string, unknown>,
  sessionCwd: string | undefined,
  executionNodeId: string,
): Promise<Record<string, unknown>> {
  if (method !== Methods.NATIVE_SESSION_SWITCH_PROFILE || !sessionCwd) return params;
  const requestedTier = params.privacyTier;
  if (requestedTier !== undefined && !isPrivacyTier(requestedTier)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Unknown privacy tier');
  }
  const projectTier = await resolveWorkspacePrivacyTier(sessionCwd, executionNodeId);
  if (!projectTier) return params;

  if (requestedTier && requestedTier !== projectTier) {
    // Only `local` is a strict narrowing of `personal` or `employer`; personal <-> employer conflict.
    if (requestedTier === 'local') return { ...params, privacyTier: 'local' };
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Workspace privacy tier "${projectTier}" conflicts with requested tier "${requestedTier}"`,
    );
  }
  return { ...params, privacyTier: requestedTier ?? projectTier };
}
