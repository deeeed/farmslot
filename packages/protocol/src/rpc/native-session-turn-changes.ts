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
