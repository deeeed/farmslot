import type { WorkspaceIndexDelta, WorkspaceIndexResult } from '../rpc/workspace-index.js';

/** What turns sorted list `from` into sorted list `to`. */
export function diffSortedPaths(
  from: readonly string[],
  to: readonly string[],
): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  let left = 0;
  let right = 0;
  while (left < from.length || right < to.length) {
    if (right >= to.length || (left < from.length && from[left] < to[right]))
      removed.push(from[left++]);
    else if (left >= from.length || to[right] < from[left]) added.push(to[right++]);
    else {
      left++;
      right++;
    }
  }
  return { added, removed };
}

/** The sorted list a delta makes of `paths`; undefined when it does not fit them. */
export function applyPathDelta(
  paths: readonly string[],
  delta: Pick<WorkspaceIndexDelta, 'added' | 'removed'>,
): string[] | undefined {
  const next: string[] = [];
  let removed = 0;
  let added = 0;
  for (const path of paths) {
    while (added < delta.added.length && delta.added[added] < path) next.push(delta.added[added++]);
    if (delta.added[added] === path) return undefined;
    if (delta.removed[removed] === path) removed++;
    else next.push(path);
  }
  if (removed !== delta.removed.length) return undefined;
  return next.concat(delta.added.slice(added));
}

/**
 * The full index a reply leaves a reader with. An unchanged revision returns `held` itself, so
 * whatever was built from its list still stands. Undefined when the reader needs the full list.
 */
export function mergeWorkspaceIndex(
  held: WorkspaceIndexResult | undefined,
  reply: WorkspaceIndexResult,
): WorkspaceIndexResult | undefined {
  if (reply.full) return reply;
  if (!held?.full || reply.delta?.from !== held.revision) return undefined;
  const { delta, ...rest } = reply;
  if (!delta.added.length && !delta.removed.length) {
    if (reply.revision !== held.revision) return undefined;
    return reply.source === held.source && reply.truncated === held.truncated
      ? held
      : { ...rest, full: held.full };
  }
  const full = applyPathDelta(held.full, delta);
  return full && { ...rest, full };
}
