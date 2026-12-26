import {
  Methods,
  type NativeWorkspaceIndexParams,
  type WorkspaceIndexResult,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import { isAbsolutePath } from '../t3/features/files/filePath';
import { resolveMarkdownInlineCodePresentation } from '../t3/lib/markdownLinks';

import { nativeFileLocation, type NativeWorkspaceTarget } from './native-workspace-target';

/** Whether path-shaped inline code may become a tappable file. */
export type InlineFileLinkFilter = (code: string) => boolean;

export function workspaceIndexQuery(target: NativeWorkspaceTarget, ownerId: string) {
  const params: NativeWorkspaceIndexParams = {
    sessionId: target.sessionId,
    executionNodeId: target.executionNodeId,
    ...(target.worker ? { worker: target.worker } : {}),
  };
  return nativeObservationQuery<WorkspaceIndexResult>(
    Methods.NATIVE_SESSION_WORKSPACE_INDEX,
    params,
    ownerId,
  );
}

/** Binary search: an index lists its paths in UTF-16 code unit order, which is how `<` compares. */
function listsPath(paths: readonly string[], path: string): boolean {
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (paths[middle]! < path) low = middle + 1;
    else high = middle;
  }
  return paths[low] === path;
}

/**
 * Links a relative path only when the session's file index lists it. A path missing from a
 * truncated index, or any path before the first index arrives (`paths` undefined), is unconfirmed
 * and stays code. Absolute and `~/` paths name their file outright, so the gateway decides on tap.
 */
export function workspaceFileLinkFilter(
  paths: readonly string[] | undefined,
  cwd: string,
): InlineFileLinkFilter {
  return (code) => {
    const link = resolveMarkdownInlineCodePresentation(code);
    const location = link && nativeFileLocation(link.href, cwd);
    if (!location) return false;
    if (isAbsolutePath(link.path) || link.path.startsWith('~/')) return true;
    return paths !== undefined && listsPath(paths, location.path);
  };
}
