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

/** The scoped request and the check each returned target must pass before the caller sees it. */
export interface ScopedNativeWorkspaceResolve {
  params: Record<string, unknown>;
  admit(result: unknown): unknown;
}

/**
 * Validates `native.session.workspace.resolve` and keeps only the base directories the caller
 * could preview: inside a registered slot on the session's node, or, for an admin in a Bypass
 * session, any directory the sensitive-file denylist allows. The cwd is always searched. A Bypass
 * target outside the cwd must also pass the denylist itself, as the preview checks it per file.
 */
export async function scopeNativeWorkspaceResolveParams(
  principal: Principal,
  params: Record<string, unknown>,
  allowWorkers: boolean,
  deps: ExternalWorkspaceDeps = {},
): Promise<ScopedNativeWorkspaceResolve> {
  const input = normalizeNativeWorkspaceResolveInput(params);
  if (!input.ok) throw new GatewayMethodError('INVALID_PARAMS', input.error);
  const admitAll = (result: unknown) => result;
  if (input.baseDirs.length === 0)
    return { params: { ...params, paths: input.paths, baseDirs: [] }, admit: admitAll };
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
  const admitTarget = (target: string | null) =>
    target === null ||
    isWithin(session.cwd, target) ||
    !checkExternalFileDenylist(target, { homeDir }).blocked
      ? target
      : null;
  return {
    params: { ...params, paths: input.paths, baseDirs },
    admit: bypassAdmin
      ? (result) =>
          isResolveResult(result)
            ? { ...result, resolved: result.resolved.map(admitTarget) }
            : result
      : admitAll,
  };
}

function isResolveResult(value: unknown): value is { resolved: (string | null)[] } {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { resolved?: unknown }).resolved)
  );
}
