import { useEffect, useMemo, useState } from 'react';

import { Methods, type WorkspaceIndexResult } from '@farmslot/protocol';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import type { NativeWorkspaceTarget } from '../../lib/native-workspace-target';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { workspaceAllowsMethod } from '../../lib/workspace-access';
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
  const access = useWorkspaceRenderAccess();
  const indexed =
    workspace !== undefined &&
    workspaceAllowsMethod(access, Methods.NATIVE_SESSION_WORKSPACE_INDEX, workspace);
  const owner = getResourceNativeOwnerId();
  const query = useMemo(
    () => (focused && owner && indexed ? workspaceIndexQuery(workspace, owner) : undefined),
    [focused, owner, indexed, workspace],
  );
  const { data, error } = useResourceQuery(query);
  const queryId = query?.id;
  useEffect(() => {
    // After the query is observed: nobody was told of files added or removed while nothing
    // observed the list. A failed read is reported by the observed state.
    if (query) void getResourceCache()?.retry(query);
    // A new target object for the same session is the same list.
  }, [queryId]);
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
    () =>
      !indexed || cwd === undefined || unavailable
        ? undefined
        : workspaceFileLinkFilter(paths, cwd),
    [indexed, cwd, paths, unavailable],
  );
}
