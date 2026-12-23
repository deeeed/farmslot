import type { NativeSessionTargetParams } from './native-session.js';

/** Most paths one workspace index lists. */
export const WORKSPACE_INDEX_PATH_LIMIT = 200_000;

export type WorkspaceIndexSource = 'git' | 'rg' | 'walk';

export interface WorkspaceIndexDelta {
  /** The revision this delta applies to: the reader's `since`. */
  from: string;
  added: string[];
  removed: string[];
}

/** Every file of one workspace, sorted by UTF-16 code unit, or what changed since `since`. */
export interface WorkspaceIndexResult {
  /** Hash of the sorted path list. */
  revision: string;
  source: WorkspaceIndexSource;
  /** The workspace holds more than `WORKSPACE_INDEX_PATH_LIMIT` files. */
  truncated: boolean;
  /** The whole list: a first read, or `since` is no longer held. */
  full?: string[];
  delta?: WorkspaceIndexDelta;
}

export interface FsIndexParams {
  slotId: string;
  /** The revision the reader already holds. */
  since?: string;
}

export interface NativeWorkspaceIndexParams extends NativeSessionTargetParams {
  since?: string;
}

/** Gateway to node. The gateway watches the workspace, so it knows when a held list still holds. */
export interface NodeFsIndexParams {
  root: string;
  /** The current run's task directory, listed even when Git ignores it. */
  taskDir?: string;
  since?: string;
  /** Nothing changed since the node listed this revision: answer from it without listing. */
  accept?: string;
  /** Nothing watches this workspace: reuse the held list only while Git looks unchanged. */
  unwatched?: boolean;
  /** Answer with the revision alone. */
  summary?: boolean;
}
