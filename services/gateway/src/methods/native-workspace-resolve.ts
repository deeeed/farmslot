import { normalizeNativeWorkspaceResolveInput, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { isAdminPrincipal } from '../security/authorization.js';
import { checkExternalFileDenylist } from '../security/external-file-denylist.js';

import { defaultResolveSession } from './native-workspace-external.js';
import {
  defaultResolveHomeDir,
  type ExternalWorkspaceDeps,
  listRegisteredSlotRootsForNode,
} from './native-workspace-external-resolve.js';

const isWithin = (root: string, dir: string) => dir === root || dir.startsWith(`${root}/`);

/**
 * Validates `native.session.workspace.resolve` and keeps only the base directories the caller
 * could preview: inside a registered slot on the session's node, or, for an admin in a Bypass
 * session, any directory the sensitive-file denylist allows. The cwd is always searched.
 */
export async function scopeNativeWorkspaceResolveParams(
  principal: Principal,
  params: Record<string, unknown>,
  allowWorkers: boolean,
  deps: ExternalWorkspaceDeps = {},
): Promise<Record<string, unknown>> {
  const input = normalizeNativeWorkspaceResolveInput(params);
  if (!input.ok) throw new GatewayMethodError('INVALID_PARAMS', input.error);
  if (input.baseDirs.length === 0) return { ...params, paths: input.paths, baseDirs: [] };
  const { session, owner } = await (deps.resolveSession ?? defaultResolveSession)(
    principal,
    params,
    allowWorkers,
  );
  const homeDir = await (deps.resolveHomeDir ?? defaultResolveHomeDir)(
    session.executionNodeId,
    owner,
  );
  const bypassAdmin = isAdminPrincipal(principal) && session.approvalMode === 'bypass';
  const slots = bypassAdmin
    ? []
    : await (deps.listSlotRoots ?? listRegisteredSlotRootsForNode)(
        session.executionNodeId,
        homeDir,
      );
  const baseDirs = input.baseDirs.filter(
    (dir) =>
      !checkExternalFileDenylist(dir, { homeDir }).blocked &&
      (bypassAdmin || slots.some((slot) => isWithin(slot.root, dir))),
  );
  return { ...params, paths: input.paths, baseDirs };
}
