// Deleting runs, and removing the storage ended runs leave behind.

export interface RunDeleteParams {
  runId: string;
  /** Also remove the retained bundles only this run referenced, and report the space freed. */
  collectBundles?: boolean;
}

/** What removing a deleted run's own retained bundles freed. */
export interface RunBundleCollection {
  reclaimedBytes: number;
  /** Why some bundles stay; the run itself is deleted. */
  error?: string;
}

export interface RunDeleteResult {
  ok: boolean;
  /** Why the run's backlog item or work graph was not updated; the run itself is deleted. */
  linkError?: string;
  /** Present when `collectBundles` was asked for. */
  bundles?: RunBundleCollection;
}

export interface RunBulkDeleteParams {
  runIds: string[];
  /** Also remove the retained bundles only these runs referenced, and report the space freed. */
  collectBundles?: boolean;
}

export interface RunBulkDeleteResult {
  deleted: number;
  deletedRunIds?: string[];
  /** Deleted runs whose backlog item or work graph was not updated, with the reason. */
  linkErrors?: { runId: string; reason: string }[];
  /** Runs left in place, with the reason. */
  skipped?: { runId: string; reason: string }[];
  /** Present when `collectBundles` was asked for. */
  bundles?: RunBundleCollection;
}

export interface RunCleanupParams {
  dryRun?: boolean;
  /** Dry run only: preview archive expiry at this age, whatever the configured setting. */
  archiveRetentionDays?: number;
}

/** Archived run storage past `runBundleRetention.archiveRetentionDays`, removed or proposed by dry-run. */
export interface RunArchivePurge {
  /** One row per archive directory: a run id, or `slot-scaffolding-<slot>`. */
  purged: { key: string; entries: number; bytes: number }[];
  /** Why other expired archives stay, counted per reason. */
  held: Record<string, number>;
  failed: string[];
  /** Why nothing was looked at. */
  skipped?: string;
}

export interface RunCleanupResult {
  archivePurge?: RunArchivePurge;
  /** Retired execution caches removed, or proposed by dry-run. Retained evidence is preserved. */
  cacheDirsRemoved?: string[];
  taskDirsRemoved: string[];
  runsArchived: string[];
  syntheticRunsDeleted: string[];
}
