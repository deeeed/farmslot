import { useMemo, useState } from 'react';

import type { WorkspaceIndexResult } from '@farmslot/protocol';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import {
  type InlineFileLinkFilter,
  workspaceFileLinkFilter,
  workspaceIndexQuery,
} from '../../lib/workspace-file-links';

interface HeldIndex {
  scope: string;
  /** Undefined when the index could not be read. */
  index?: WorkspaceIndexResult;
}

/**
 * Which inline code paths this conversation's messages link, from the session's cached file index:
 * one observed read per focused conversation, whatever its message count. Undefined, which links
 * every path-shaped span, when the session's files or their index cannot be read.
 */
export function useWorkspaceFileLinks(
  workspace: NativeWorkspaceTarget | undefined,
): InlineFileLinkFilter | undefined {
  const focused = useSafeIsFocused();
  const owner = getResourceNativeOwnerId();
  const query = useMemo(
    () => (focused && owner && workspace ? workspaceIndexQuery(workspace, owner) : undefined),
    [focused, owner, workspace],
  );
  const { data, error } = useResourceQuery(query);
  const cwd = workspace?.cwd;
  const scope = JSON.stringify([
    owner,
    workspace?.executionNodeId,
    workspace?.sessionId,
    workspace?.worker,
    cwd,
  ]);
  const [stored, setStored] = useState<HeldIndex>();
  let held = stored?.scope === scope ? stored : undefined;
  // A screen in the background, or a reread in flight, keeps the links it showed.
  if (data ? held?.index?.revision !== data.revision : error && !held) {
    held = { scope, index: data };
    setStored(held);
  }
  const paths = held?.index?.full;
  const unavailable = held !== undefined && !paths;
  return useMemo(
    () => (cwd === undefined || unavailable ? undefined : workspaceFileLinkFilter(paths, cwd)),
    [cwd, paths, unavailable],
  );
}
