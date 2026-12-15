import path from 'node:path';

import { normalizeNativeWorkspaceResolveInput, type Principal } from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { isAdminPrincipal } from '../security/authorization.js';
import { checkExternalFileDenylist } from '../security/external-file-denylist.js';

import { defaultResolveSession } from './native-workspace-external.js';
import {
  canonicalExternalRoots,
  defaultResolveHomeDir,
  type ExternalWorkspaceDeps,
  listRegisteredSlotRootsForNode,
  matchingExternalRootPath,
} from './native-workspace-external-resolve.js';

const isWithin = (root: string, dir: string) =>
  dir === root || dir.startsWith(root === '/' ? root : `${root}/`);

/** The scoped request and the check each returned target must pass before the caller sees it. */
export interface ScopedNativeWorkspaceResolve {
  params: Record<string, unknown>;
  admit(result: unknown): unknown;
}

/**
 * Validates `native.session.workspace.resolve` and keeps only the base directories the caller
 * could preview, in the conversation's order: inside a registered slot on the session's node (any
 * mode) or, for an admin in a Bypass session, a configured external folder.
 * The cwd is always searched first. A Bypass target outside the cwd and the
 * slots must also pass the denylist itself, as the preview checks it per file.
 */
export async function scopeNativeWorkspaceResolveParams(
  principal: Principal,
  params: Record<string, unknown>,
  allowWorkers: boolean,
  deps: ExternalWorkspaceDeps = {},
): Promise<ScopedNativeWorkspaceResolve> {
  const input = normalizeNativeWorkspaceResolveInput(params);
  if (!input.ok) throw new GatewayMethodError('INVALID_PARAMS', input.error);
  const admitAll = (result: unknown) => wellFormed(result, input.paths.length);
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
  const slots = await (deps.listSlotRoots ?? listRegisteredSlotRootsForNode)(
    session.executionNodeId,
    homeDir,
  );
  const inSlot = (dir: string) => slots.some((slot) => isWithin(slot.root, dir));
  const roots = bypassAdmin
    ? await canonicalExternalRoots(session.executionNodeId, homeDir, deps)
    : [];
  const canonicalAllowed = (dir: string) => {
    if (checkExternalFileDenylist(dir, { homeDir }).blocked) return null;
    let closest: { prefix: string; canonical: string } | undefined;
    for (const root of roots) {
      if (root.blockedReason) continue;
      const prefix = matchingExternalRootPath(root, dir);
      if (prefix !== null && prefix.length > (closest?.prefix.length ?? 0)) {
        closest = { prefix, canonical: root.canonical };
      }
    }
    if (!closest) return null;
    const canonical = path.posix.join(closest.canonical, dir.slice(closest.prefix.length));
    return checkExternalFileDenylist(canonical, { homeDir }).blocked ? null : canonical;
  };
  // The conversation's order is kept, nearest named directory first, so a path resolves where
  // the message that names it points. The host's first existing match decides: in Bypass, a
  // denied one is refused rather than replaced by a later match, as the name is ambiguous.
  const baseDirs = [
    ...new Set(
      input.baseDirs
        .map((dir) => (inSlot(dir) ? dir : canonicalAllowed(dir)))
        .filter((dir) => dir !== null),
    ),
  ];
  const admitTarget = (target: string | null) =>
    target === null || isWithin(session.cwd, target) || inSlot(target) || canonicalAllowed(target)
      ? target
      : null;
  return {
    params: { ...params, paths: input.paths, baseDirs },
    admit: (result) => {
      const checked = wellFormed(result, input.paths.length);
      return bypassAdmin && isResolveResult(checked)
        ? { ...checked, resolved: checked.resolved.map(admitTarget) }
        : checked;
    },
  };
}

/** A result with one string or null per requested path; anything else resolves nothing. */
function wellFormed(result: unknown, count: number): unknown {
  return isResolveResult(result) && result.resolved.length === count
    ? result
    : { resolved: Array.from({ length: count }, () => null) };
}

function isResolveResult(value: unknown): value is { resolved: (string | null)[] } {
  if (typeof value !== 'object' || value === null || !('resolved' in value)) return false;
  const { resolved } = value;
  return (
    Array.isArray(resolved) &&
    resolved.every((target) => target === null || typeof target === 'string')
  );
}
