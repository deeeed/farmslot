/** ADR-069 source authority. Paths and credentials never belong in portable records. */
export interface SourceEntryRef {
  sourceId: string;
  entry: string;
}

export interface SourceDeclaration {
  id: string;
  kind: 'pack' | 'recipe-library' | 'helper';
  repo: string;
  ref?: string;
}

export interface SourceConfiguration {
  schemaVersion: 1;
  revision: number;
  pollIntervalMs: number;
  sources: SourceDeclaration[];
  packs: Record<string, SourceEntryRef>;
}

/**
 * `commit` and `local-patch` are run-scoped only (ADR-069 Amendment 2). A local patch pin keeps
 * only digests: its content is a gateway-sealed snapshot, never part of a durable record.
 */
export type SourceSelectionKind = 'branch' | 'main' | 'commit' | 'local-patch';

/** Durable facts of a gateway-sealed local patch snapshot; never its content or a path. */
export interface SourcePatchFacts {
  /** Exact upstream commit the patch applies to. */
  baseCommit: string;
  /** Lowercase hex SHA-256 of the sealed UTF-8 unified diff. */
  patchSha256: string;
  patchLabel?: string;
}

export interface SourcePin extends Partial<SourcePatchFacts> {
  sourceId: string;
  selection: SourceSelectionKind;
  /** Branch name, `main`, the exact commit, or the base commit of a local patch. */
  ref: string;
  scope: 'run' | 'node' | 'farm';
  targetId: string;
  actor: string;
  declarationRevision: number;
  revision: number;
  baseMainCommit: string;
  createdAt: string;
  /** Tree digest of base commit plus sealed patch, verified by the gateway at pin time. */
  patchTreeDigest?: string;
}

export interface SourceResolution {
  sourceId: string;
  ref: string;
  declarationRevision: number;
  generation: number;
  commit?: string;
  refObject?: string;
  objectFormat?: 'sha1' | 'sha256';
  treeDigest?: string;
  resolvedAt?: string;
  status: 'resolved' | 'stale' | 'failed';
  reason?: string;
  rewrites: Array<{ before: string; after: string; observedAt: string }>;
}

export interface SourceLockEntry {
  sourceId: string;
  kind: SourceDeclaration['kind'];
  repo: string;
  declaredRef: string;
  effectiveRef: string;
  commit: string;
  objectFormat: 'sha1' | 'sha256';
  treeDigest: string;
  resolutionGeneration: number;
  scope: 'run' | 'node' | 'farm';
  pin?: SourcePin;
  dependencies: SourceEntryRef[];
  /** Present only for local patches: `commit` is the base and `treeDigest` the patched tree. */
  baseCommit?: string;
  patchSha256?: string;
  patchLabel?: string;
}

export interface SourceLock {
  schemaVersion: 1;
  context: { project: string; nodeId?: string; runId?: string };
  generation: number;
  declarationRevision: number;
  pinRevision: number;
  resolvedAt: string;
  entries: SourceLockEntry[];
  packBindings: Record<string, SourceEntryRef>;
  /** Present (and only `true`) when any entry applies a local patch; blocks public export. */
  containsLocalPatch?: true;
  digest: string;
}

export interface SourceMaterializationReceipt {
  schemaVersion: 1;
  id: string;
  nodeId: string;
  lockDigest: string;
  verifiedAt: string;
  sources: Array<{
    sourceId: string;
    commit: string;
    treeDigest: string;
    protection: 'read-only-volume';
    patchSha256?: string;
  }>;
}

export interface RunSourceProvenance {
  state: 'locked';
  attemptId: string;
  lock: SourceLock;
  /** Stable execution-input lock retained across tasks with identical source inputs. */
  workerLock: SourceLock;
  receiptIds: string[];
  bindings: SourceEntryRef[];
  attempts: SourceExecutionAttemptReceipt[];
  /** Mirrors the lock: unpublished local patch inputs refuse public bench export. */
  containsLocalPatch?: true;
}

/** Read-only planning is revalidated before a run owns any source-dependent effect. */
export interface RunSourcePlan {
  state: 'planned';
  /** Slot used to validate configuration, separate from the caller's placement request. */
  validatedSlotId?: string;
  lock: SourceLock;
  workerLock: SourceLock;
  bindings: SourceEntryRef[];
}

export interface SourceExecutionAttemptReceipt {
  id: string;
  receiptIds: string[];
}

/** An execution-local attestation adds paths only inside the authenticated node boundary. */
export interface SourceMaterialization {
  lock: SourceLock;
  receipt: SourceMaterializationReceipt;
  roots: Record<string, string>;
  receiptPath: string;
}

export interface SourceNodeStatus {
  nodeId: string;
  materializations: Array<{
    lockDigest: string;
    sources: SourceMaterializationReceipt['sources'];
    verifiedAt?: string;
    drift: string[];
  }>;
}

export interface RunSourceStatus {
  runId: string;
  state: 'planned' | 'locked' | 'unknown-legacy';
  lockDigest?: string;
  attemptId?: string;
  canSelectSources?: boolean;
  selectionRefusal?: string;
  containsLocalPatch?: boolean;
}
