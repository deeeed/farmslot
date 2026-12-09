import type { RunReplayStepParams } from '../rpc/run.js';

import type { ExecutionTemplateSourceRoot } from './execution-templates.js';
import { PipelineSteps, type Run } from './runs.js';

export function staticReviewReplayBlock(
  run: Pick<Run, 'reviewWorkspaceTarget' | 'reviewWorkspace' | 'agentContexts'>,
  params: Pick<RunReplayStepParams, 'stepName' | 'runner' | 'model' | 'freshDispatch'>,
): string | null {
  if (!run.reviewWorkspaceTarget) return null;
  if (run.reviewWorkspace?.transferredTo)
    return `This review workspace belongs to run ${run.reviewWorkspace.transferredTo.runId}. Continue that review run's lineage.`;
  if (run.reviewWorkspace?.retirement && !run.reviewWorkspace.cleanedAt)
    return 'Workspace retention cleanup is pending; retry after the owned operation settles.';
  const ownsAttempt = Boolean(
    run.reviewWorkspace || run.agentContexts?.some((context) => context.id === 'review'),
  );
  if (
    ownsAttempt &&
    (params.runner !== undefined || params.model !== undefined || params.freshDispatch)
  )
    return 'A different reviewer requires a new review request. The current attempt, runner and artifacts have not been changed.';
  const launchSteps: readonly string[] = [
    PipelineSteps.FIND_SLOT,
    PipelineSteps.WRITE_TASK,
    PipelineSteps.PREPARE,
  ];
  if (ownsAttempt && launchSteps.includes(params.stepName))
    return 'This static review already owns a workspace. Request another review instead of replaying setup.';
  if (ownsAttempt && params.stepName === PipelineSteps.DISPATCH) {
    if (!run.reviewWorkspace || run.reviewWorkspace.cleanedAt)
      return 'The static review source workspace is unavailable; only saved-artifact monitor replay is possible.';
    if (!run.agentContexts?.some((context) => context.id === 'review'))
      return 'The static review has no recorded reviewer session to resume.';
  }
  if (params.stepName === 'monitor' && !run.reviewWorkspace)
    return 'This static review has no workspace to resume. Request another review.';
  return null;
}

export interface ReviewWorkspaceSupportSource {
  name: string;
  root: ExecutionTemplateSourceRoot;
  subpath?: string;
}
export interface ReviewWorkspaceSupportEntry extends ReviewWorkspaceSupportSource {
  entry: string;
}
/**
 * A review skill run by its own mechanism (ADR-058 Amendment 4): the skill repository's
 * `tools/install` installs it for `repo` into the review checkout, as an engineer installs it,
 * and its `scripts/review-task.mjs` round folder is the review.
 */
export interface ReviewWorkspaceSkillEntry extends ReviewWorkspaceSupportEntry {
  install?: { repo: string };
}
/** Trusted farm configuration. This contract accepts files and installed packages, never commands. */
export interface ReviewWorkspaceSupportConfig {
  skills?: ReviewWorkspaceSkillEntry[];
  libraries?: ReviewWorkspaceSupportSource[];
  runtime?: ReviewWorkspaceSupportEntry;
  environment?: Record<string, string>;
}
export interface ReviewWorkspaceSupportBinding {
  /** Immutable node cache outside the run's source and writable output roots. */
  path: string;
  sha256: string;
  sources: Array<{
    kind: 'skill' | 'library' | 'runtime';
    name: string;
    sourceRevision?: string;
    sourceDirty?: boolean;
    packageName?: string;
    packageVersion?: string;
  }>;
  skills: Array<{
    name: string;
    path: string;
    /** Installed with the frozen skill repository's `tools/install` (ADR-058 Amendment 4). */
    install?: {
      repo: string;
      /** Frozen skill source tree on the node: `tools/` and the skill directory. */
      source: string;
      /** `<domain>/<skill>`, the installer's `--include`. */
      include: string;
      /** The installed directory name, `mms-<skill>`. */
      installedName: string;
    };
  }>;
  runtime?: { name: string; path: string };
  /** Literal configuration with {{support}} and {{<key>_repo}} bound at native launch. Never credentials. */
  environment: Record<string, string>;
  /** Consumer checkouts read at these revisions on the execution node. */
  references?: Array<{
    name: string;
    path: string;
    headSha?: string;
    dirty?: boolean;
    missing?: true;
  }>;
}

export const DEFAULT_REVIEW_WORKSPACE_RETENTION_DAYS = 7;

/** Trusted project policy, applied only to newly allocated review workspaces. */
export interface ReviewWorkspacePolicy {
  retentionDays?: number;
  /** Absolute path on the selected execution node. */
  root?: string;
}

/** Operator-selected machine for a static review without a slot. */
export interface ReviewWorkspaceTarget {
  machine: string;
}

/** Immutable PR inputs captured before a workspace reviewer starts. */
export interface ReviewWorkspaceSubject {
  repository: string;
  repositoryUrl: string;
  headSha: string;
  /** Exact comparison base; a warm review uses the last reviewed head. */
  baseSha: string;
  /** Frozen PR base for whole-contribution scope inventory. */
  contributionBaseSha?: string;
  branch: string;
  title: string;
  body: string;
  capturedAt: string;
  url?: string;
}

/** A review skill's round folder, `temp/tasks/review/<target>/r<N>` in the review checkout. */
export interface ReviewTaskRound {
  /** Absolute path on the execution node. */
  folder: string;
  round: number;
  mode: 'cold' | 'warm';
  headSha: string;
  /** The skill revision `review-task.mjs` recorded. */
  revision: string;
  startedAt: string;
  /** The attempt opened by the skill's initial checklist mark. */
  attemptId: string;
}

/** Trusted binding created by the execution runtime, never supplied by a caller. */
export interface ReviewWorkspaceBinding {
  workspaceId: string;
  machine: string;
  executionNodeId: string;
  checkoutPath: string;
  taskPath: string;
  artifactPath: string;
  /** Exact predecessor source identity used for an exclusive stopped-session transfer. */
  continuedFrom?: { runId: string; headSha: string; baseSha: string; taskPath: string };
  /**
   * Durable claim by another run: the successor that continued this workspace (this run can no
   * longer execute or reclaim it), or, on a continuation that never launched its reviewer, the
   * predecessor it handed the workspace back to.
   */
  transferredTo?: { runId: string; generation: number };
  support?: ReviewWorkspaceSupportBinding;
  /** The skill's review round this run owns (ADR-058 Amendment 4), from its `review.json`. */
  reviewTask?: ReviewTaskRound;
  /** Frozen retention policy. Configuration changes do not move existing bindings. */
  retentionDays?: number;
  retainedAt?: string;
  /** Confirmed terminal/native worker stop, independent of result retention. */
  executionStoppedAt?: string;
  retainedUntil?: string;
  /** Durable admission fence, written before an asynchronous node purge starts. */
  retirement?: {
    id: string;
    startedAt: string;
    pr: import('./pr-monitoring.js').MonitoredPRIdentity;
  };
  /** Stopped native worker state directories abandoned during fallback on this workspace. */
  abandonedNativeStates?: Array<{
    stateDirectory: string;
    nativeSessionId: string;
    ownerPrincipalId: string;
    runner?: string;
    runnerSessionId?: string;
    runnerSessionPath?: string;
  }>;
  /** Node receipt confirms execution files were reclaimed; durable run evidence remains. */
  cleanedAt?: string;
}
