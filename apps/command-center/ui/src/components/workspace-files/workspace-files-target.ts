import {
  type FsReadResult,
  Methods,
  type NativeWorkerControlTarget,
  type NativeWorkspaceReadResult,
  type WorkspaceIndexResult,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceNativeOwnerId } from '../../resource-cache.js';
import type { PanelOwner } from '../../utils/panel-state-storage.js';

export interface NativeFilesTarget {
  sessionId: string;
  executionNodeId: string;
  worker?: NativeWorkerControlTarget;
}

/** The workspace whose files are listed: a slot's, or a native session's. */
export type WorkspaceFilesTarget =
  | {
      kind: 'slot';
      slotId: string;
      /** The run the screen reads files for; the list does not depend on it. */
      runId?: string;
    }
  | ({ kind: 'native' } & NativeFilesTarget);

function targetParams(target: WorkspaceFilesTarget): Record<string, unknown> {
  if (target.kind === 'slot') return { slotId: target.slotId };
  const { sessionId, executionNodeId, worker } = target;
  return { sessionId, executionNodeId, ...(worker ? { worker } : {}) };
}

/** Undefined for a session until its reader is known: session reads belong to one. */
export function workspaceIndexQuery(
  target: WorkspaceFilesTarget,
): ResourceQuery<WorkspaceIndexResult> | undefined {
  if (target.kind === 'slot')
    return resourceQuery<WorkspaceIndexResult>(Methods.FS_INDEX, targetParams(target));
  const owner = getResourceNativeOwnerId();
  return owner
    ? resourceQuery<WorkspaceIndexResult>(
        Methods.NATIVE_SESSION_WORKSPACE_INDEX,
        targetParams(target),
        owner,
      )
    : undefined;
}

/** The same query the screen's own viewer reads, so an open file is read once. */
export function workspaceFileQuery(
  target: WorkspaceFilesTarget,
  path: string,
): ResourceQuery<FsReadResult | NativeWorkspaceReadResult> {
  const slot = target.kind === 'slot';
  const run = slot && target.runId ? { runId: target.runId } : {};
  return resourceQuery<FsReadResult | NativeWorkspaceReadResult>(
    slot ? Methods.FS_READ : Methods.NATIVE_SESSION_WORKSPACE_READ,
    { ...targetParams(target), ...run, path },
    getResourceNativeOwnerId(),
  );
}

/** A file or folder outside the session's checkout, by its absolute path. */
export function nativeExternalFileQuery(
  { sessionId, executionNodeId, worker }: NativeFilesTarget,
  path: string,
): ResourceQuery<NativeWorkspaceReadResult> {
  return resourceQuery<NativeWorkspaceReadResult>(
    Methods.NATIVE_SESSION_WORKSPACE_READ,
    { sessionId, executionNodeId, ...(worker ? { worker } : {}), allowExternal: true, path },
    getResourceNativeOwnerId(),
  );
}

export function workspaceFilesOwner(target: WorkspaceFilesTarget): PanelOwner {
  return target.kind === 'slot'
    ? { kind: 'slot', slotId: target.slotId }
    : { kind: 'native', executionNodeId: target.executionNodeId, sessionId: target.sessionId };
}
