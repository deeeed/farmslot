/**
 * Farm import, export and update (ADR-089). Types only: the engine is in
 * `packages/cli/src/onboarding/`, and clients that show a plan or a version import nothing at runtime.
 */

/** What was installed. Optional on a pack's `state.json` entry; older installs have none. */
export interface PackOrigin {
  kind: 'git' | 'archive' | 'directory' | 'generated';
  /** Credential-free, from `canonicalSourceRepo`. */
  sourceUrl?: string;
  /** Absent means the remote's default branch. */
  ref?: string;
  /** Full object id. */
  installedSha?: string;
  /** Submodules follow their own branch, so the pack commit alone does not name the content. */
  submodules?: PackSubmodule[];
  archiveSha256?: string;
  /** Absent when an older install was recognised from its clone. */
  installedAt?: string;
  /** False unless the operator turns it on. */
  autoCheckUpdates: boolean;
}

export interface PackSubmodule {
  path: string;
  url: string;
  ref?: string;
  sha: string;
}

/** What was last seen on the remote, stored apart from `state.json`. */
export interface PackCheck {
  /** Last attempt that got an answer. */
  lastCheckedAt?: string;
  lastAttemptAt: string;
  state: PackCheckState;
  /** `.` for the pack, else the submodule path. */
  remoteShas: Record<string, string>;
  error?: PackCheckError;
}

export type PackCheckState = 'current' | 'update-available' | 'unknown';
export type PackCheckError = 'offline' | 'auth' | 'ref-missing' | 'timeout' | 'refused';

export type ProjectOperationErrorCode =
  | 'SOURCE_REFUSED'
  | 'SOURCE_AUTH'
  | 'SOURCE_OFFLINE'
  | 'SOURCE_BOUND'
  | 'REF_MISSING'
  | 'PACK_INVALID'
  | 'NAME_TAKEN'
  | 'PLAN_STALE'
  | 'PROJECT_BUSY'
  | 'LOCAL_CONFLICT'
  | 'NOT_INSTALLED'
  | 'EXPORT_REFUSED';

export interface ProjectPlanCommit {
  /** `.` for the pack, else the submodule path. */
  path: string;
  url: string;
  from?: string;
  to: string;
  /** Commits from `from` to `to`; absent when `from` is unknown. */
  commits?: number;
  /** `to` does not contain `from`: a force push, or a tag that moved. */
  rewritten?: boolean;
}

export interface ProjectPlanScript {
  when: string;
  command: string;
  changed: boolean;
  /** Pack files the command names, with their content. */
  files: Array<{ path: string; content: string }>;
}

export type ProjectPlanFileChange = 'add' | 'edit' | 'delete' | 'keep-local' | 'conflict';

export interface ProjectPlanFile {
  path: string;
  change: ProjectPlanFileChange;
  /** `project.json` settings the local copy keeps, or that conflict, as dotted keys. */
  keys?: string[];
  diff?: string;
}

export interface ProjectPlan {
  planId: string;
  operationId: string;
  kind: 'import' | 'update';
  pack: { name: string; description?: string };
  commits: ProjectPlanCommit[];
  projects: Array<{ name: string; repoUrl: string; platform: string; slots: number }>;
  scripts: ProjectPlanScript[];
  files: ProjectPlanFile[];
  /** Reasons apply would refuse whatever the operator accepts. */
  blockers: string[];
  notes: string[];
  /** An update that would install exactly what is installed. */
  upToDate: boolean;
}

export interface ProjectSourceStatus {
  project: string;
  kind: 'installed' | 'source-bound' | 'unmanaged';
  pack?: string;
  origin?: PackOrigin;
  check?: PackCheck;
  localEdits: number;
}
