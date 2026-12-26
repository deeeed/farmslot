import type { NativeSessionInfo, NativeSessionTargetParams } from './native-session.js';

/** Normalized compaction metadata carried on `context.compacted` session events. */
export interface NativeSessionCompactionEvent {
  trigger: 'auto' | 'manual';
  boundaryId?: string;
  preTokens?: number;
  postTokens?: number;
}

export interface NativeTurnFile {
  /** Relative to the repository root. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  /** Absent for a binary file. */
  additions?: number;
  deletions?: number;
}

/**
 * What a turn changed in the session's Git working tree: the host's checkpoints before and after
 * it (`from`, `to`) and the files that differ. `unavailable` says why there are none to show.
 */
export interface NativeTurnChanges {
  from?: string;
  to?: string;
  files: NativeTurnFile[];
  /** More files changed than are listed. */
  truncated?: boolean;
  unavailable?: string;
}

/**
 * Puts the files of the session's Git working tree back as they were before the turn of the
 * `turn.changes` event at `sequence`. That undoes every later change too, not only that turn's.
 * With the sequence of a `files.restored` event it undoes that restore. `HEAD`, the index and
 * branches do not move. Refused while a turn runs or another open session uses the checkout.
 */
export interface NativeSessionRestoreFilesParams extends NativeSessionTargetParams {
  sequence: number;
}
export interface NativeSessionRestoreFilesResult {
  session: NativeSessionInfo;
  /** The `files.restored` event's changes. */
  changes: NativeTurnChanges;
}

/** `data` of a `files.restored` event. */
export interface NativeFilesRestoredData {
  /** The event whose files were put back. */
  sequence: number;
  /** It undid an earlier restore. */
  undo?: true;
  /** Some files could not be put back, or the host stopped before it could tell. */
  incomplete?: true;
}

/** Starts a chat in a new Git worktree of the repository its `cwd` is in. */
export interface NativeSessionWorktree {
  /** Branch or commit it starts from; the checkout's current commit when absent. */
  base?: string;
  /** The new branch; named by the host when absent. */
  branch?: string;
}
