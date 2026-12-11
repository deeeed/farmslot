import type { NativeSessionTargetParams } from './native-session.js';

/** Most relative paths and base directories one `native.session.workspace.resolve` call checks. */
export const NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT = 64;
export const NATIVE_WORKSPACE_RESOLVE_BASE_LIMIT = 8;

/**
 * Finds which file a relative path in a conversation names, on the session's execution node.
 * Each path is tried under the session cwd, then under each base directory in order.
 */
export interface NativeWorkspaceResolveParams extends NativeSessionTargetParams {
  /** Relative paths without `..` segments, as an agent wrote them. */
  paths: string[];
  /** Absolute directories named in the conversation near the paths, most relevant first. */
  baseDirs?: string[];
}

export interface NativeWorkspaceResolveResult {
  /** Index-aligned with `paths`: the absolute path that exists, or null when none does. */
  resolved: Array<string | null>;
}

export type NativeWorkspaceResolveInput =
  | { ok: true; paths: string[]; baseDirs: string[] }
  | { ok: false; error: string };

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((entry) => typeof entry === 'string' && entry.trim() !== '' && !entry.includes('\0'));
const hasParentSegment = (path: string) => path.split('/').includes('..');

/** Shared validation for `native.session.workspace.resolve` on the gateway and the native host. */
export function normalizeNativeWorkspaceResolveInput(
  params: Record<string, unknown>,
): NativeWorkspaceResolveInput {
  const { paths, baseDirs = [] } = params;
  if (
    !isTextList(paths) ||
    paths.length === 0 ||
    paths.length > NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT
  )
    return { ok: false, error: `paths must list 1-${NATIVE_WORKSPACE_RESOLVE_PATH_LIMIT} paths` };
  if (
    paths.some(
      (path) =>
        path.startsWith('/') ||
        path.startsWith('~') ||
        path.includes('\\') ||
        hasParentSegment(path),
    )
  )
    return { ok: false, error: 'paths must be relative, without `..`' };
  if (!isTextList(baseDirs) || baseDirs.length > NATIVE_WORKSPACE_RESOLVE_BASE_LIMIT)
    return {
      ok: false,
      error: `baseDirs must list at most ${NATIVE_WORKSPACE_RESOLVE_BASE_LIMIT} directories`,
    };
  if (baseDirs.some((dir) => !dir.startsWith('/') || dir.includes('\\') || hasParentSegment(dir)))
    return { ok: false, error: 'baseDirs must be absolute, without `..`' };
  return { ok: true, paths, baseDirs };
}
