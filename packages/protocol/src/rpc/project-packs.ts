import type {
  PackPreferences,
  ProjectOperationError,
  ProjectPlan,
  ProjectSourceStatus,
} from '../contracts/project-packs.js';

/** Compressed size of an uploaded or downloaded pack archive. */
export const PROJECT_ARCHIVE_MAX_BYTES = 10 * 1024 * 1024;

/** A new client-made UUID. Repeating one returns the operation it already names. */
type OperationId = { operationId: string };

export interface ProjectImportPlanParams extends OperationId {
  step: 'plan';
  /** A Git URL without credentials, GitHub `owner/repo`, or an uploaded `.zip` / `.tar.gz`. */
  source:
    | { kind: 'git'; url: string; ref?: string }
    | { kind: 'archive'; name: string; contentBase64: string };
  /** Only these projects of the pack. */
  projects?: string[];
  /** `<N>` or `<project=N>`. */
  slots?: string[];
  /** Let the pack own this project directory, placed by hand. */
  claim?: string;
}

export interface ProjectUpdatePlanParams extends OperationId {
  step: 'plan';
  project: string;
  /** Follow this branch, tag or commit from now on; `HEAD` returns to the default branch. */
  ref?: string;
}

/** Install what the plan showed. A plan that no longer matches is refused, never recomputed. */
export interface ProjectApplyParams extends OperationId {
  step: 'apply';
  planId: string;
  /** The operator saw the plan's scripts, which run as the gateway's user. */
  acceptScripts: true;
  /** Exact conflicting paths from the plan to replace; each is backed up first. */
  overwriteLocal?: string[];
}

export interface ProjectImportApplyParams extends ProjectApplyParams {
  /** Register, clone and sync only; setup and preflight wait. */
  noSetup?: boolean;
  preferences?: PackPreferences;
}

export type ProjectImportParams = ProjectImportPlanParams | ProjectImportApplyParams;
export type ProjectUpdateParams = ProjectUpdatePlanParams | ProjectApplyParams;

export type ProjectOperationState =
  | 'planning'
  | 'planned'
  | 'applying'
  | 'done'
  /** Installed, but some slots failed; importing the same source again repairs them. */
  | 'partial'
  | 'failed';

export interface ProjectOperationStep {
  label: string;
  detail?: string;
}

export interface ProjectOperation {
  operationId: string;
  kind: 'import' | 'update';
  state: ProjectOperationState;
  /** What was asked for, enough to fill the form again after a reload. */
  source: { url?: string; ref?: string; archive?: string; project?: string };
  /** Finished steps of the plan or apply that ran last. */
  steps: ProjectOperationStep[];
  /** What is running now. */
  activity?: string;
  plan?: ProjectPlan;
  result?: { pack: string; projects: string[]; slots: string[]; failures: string[] };
  /** With state `planned`: the project was busy, nothing changed, and the plan can be tried again. */
  error?: ProjectOperationError;
  startedAt: string;
  updatedAt: string;
}

export interface ProjectOperationParams {
  operationId: string;
}

/** `project.operation.step`, to administrators: progress without the plan. */
export interface ProjectOperationStepPayload extends Pick<
  ProjectOperation,
  'operationId' | 'state' | 'steps' | 'activity' | 'updatedAt'
> {}

/** Every project of the farm, from files. Never touches the network. */
export interface ProjectSourceStatusResult {
  projects: ProjectSourceStatus[];
}

/** With `preferences`, saves them and asks nothing; else asks the pack's remotes now. */
export interface ProjectCheckUpdatesParams {
  project: string;
  preferences?: PackPreferences;
}

export interface ProjectExportParams {
  project: string;
  format?: 'tar.gz' | 'zip';
  /** Every project of the pack, with its hooks. */
  wholePack?: boolean;
  includeLearnings?: boolean;
}

export interface ProjectExportResult {
  name: string;
  sha256: string;
  projects: string[];
  files: string[];
  notes: string[];
  contentBase64: string;
}

/**
 * What the gateway asks `farmslot internal project-operation <request-file>` to do. The child writes
 * one `ProjectChildEvent` per line to `eventsFile`, so progress outlives a gateway restart.
 */
export type ProjectChildRequest = { eventsFile: string } & (
  | {
      kind: 'plan';
      operationId: string;
      request:
        | {
            kind: 'import';
            source: string;
            ref?: string;
            projects?: string[];
            slots?: string[];
            claim?: string;
          }
        | { kind: 'update'; project: string; ref?: string };
    }
  | ({ kind: 'apply' } & Omit<ProjectImportApplyParams, 'step' | 'acceptScripts'>)
  | { kind: 'check'; projects: string[] }
  | { kind: 'preferences'; project: string; preferences: PackPreferences }
  | ({ kind: 'export'; out: string } & Omit<ProjectExportParams, 'format'>)
);

export type ProjectChildEvent =
  | ({ type: 'step' } & ProjectOperationStep)
  | { type: 'info'; message: string }
  | { type: 'planned'; plan: ProjectPlan }
  | { type: 'applied'; result: NonNullable<ProjectOperation['result']> }
  | { type: 'exported'; result: Omit<ProjectExportResult, 'name' | 'contentBase64'> }
  | { type: 'done' }
  | { type: 'error'; error: ProjectOperationError };
