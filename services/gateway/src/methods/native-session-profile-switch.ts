import path from 'node:path';

import { isPrivacyTier, Methods, type PrivacyTier } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus, loadProjectConfigs } from '../fleet/state.js';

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
 */
async function resolveWorkspacePrivacyTier(
  sessionCwd: string,
  executionNodeId: string,
): Promise<PrivacyTier | undefined> {
  const [fleet, projects] = await Promise.all([
    loadFleetStatus(false, true).catch((err: unknown) => {
      console.warn(
        `[native-session-profile-switch] fleet status unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }),
    loadProjectConfigs().catch((err: unknown) => {
      console.warn(
        `[native-session-profile-switch] project configs unavailable: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }),
  ]);
  const byProject = new Map(projects.map((project) => [project.name, project]));

  if (fleet) {
    const matchedSlot = fleet.slots.find((slot) => {
      const sameNode =
        executionNodeId === 'local'
          ? isLocal(undefined, slot.machine)
          : slot.machine === executionNodeId;
      if (!sameNode) return false;
      const slotRoot = slot.worktreePath?.trim();
      return Boolean(slotRoot) && isSameOrChildPath(sessionCwd, slotRoot!);
    });
    if (matchedSlot) {
      const tier = byProject.get(matchedSlot.project)?.privacyTier;
      if (tier) return tier;
    }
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
 * Enforce the stricter of any caller-declared `privacyTier` and the workspace project's
 * configured `privacy_tier` before forwarding `native.session.switchProfile` to the execution node.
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
    // Caller may narrow a project tier (e.g. local < employer), never widen it (personal cannot override employer/local).
    if (requestedTier === 'local') return { ...params, privacyTier: 'local' };
    if (projectTier === 'local' || projectTier === 'employer') {
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        `Workspace privacy tier "${projectTier}" cannot be relaxed to "${requestedTier}"`,
      );
    }
  }
  return { ...params, privacyTier: requestedTier ?? projectTier };
}
