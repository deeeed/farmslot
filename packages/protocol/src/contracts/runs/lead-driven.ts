// ADR-088: an interactive dev run whose worker answers to a lead session.
import type { DevInteractiveProfile } from './flows.js';

/** The native session that leads a run. */
export interface RunLeadSession {
  executionNodeId: string;
  sessionId: string;
}

export type RunWaitingOn = 'worker' | 'lead';
export type RunUnsavedWorkChoice = 'keep' | 'discard';

/** Work a close would lose. */
export interface RunUnsavedWork {
  /** Paths with uncommitted changes, relative to the checkout. */
  files: string[];
  /** Commits on no remote branch, newest first. */
  commits: Array<{ sha: string; subject: string }>;
}

export interface RunLeadReview {
  id: string;
  status: 'running' | 'completed' | 'failed';
  runner: string;
  model?: string;
  effort?: string;
  /** The commits the reviewer read. */
  baseSha: string;
  headSha: string;
  startedAt: string;
  finishedAt?: string;
  verdict?: 'approve' | 'issues';
  summary?: string;
  issueCount?: number;
  /** Review document, relative to the run's task directory. */
  artifactPath?: string;
  /** Every file the reviewer left, relative to the run's task directory. */
  artifactPaths?: string[];
  error?: string;
}

export interface RunCloseRecord {
  closedAt: string;
  outcome: 'no-pr' | 'pr';
  prRef?: string;
  unsavedWork?: RunUnsavedWorkChoice;
  branch?: string;
  /** HEAD at close. The way back to a discarded branch. */
  headSha?: string;
  /** Set only when the close threw work away: the last commit of the discarded branch. */
  discardedSha?: string;
  branchKept: boolean;
  /** Patch of the uncommitted files, relative to the run's task directory. */
  patchPath?: string;
  /** What was staged, when neither the commit nor the files held it. */
  stagedPatchPath?: string;
  /** Final diff against the dispatch baseline, relative to the run's task directory. */
  finalDiffPath?: string;
  /** Uncommitted files a discard deleted. Lists the first ones. */
  discardedFiles?: { count: number; paths: string[] };
}

export interface LeadDrivenRunState {
  leadDriven: true;
  /** Absent when nobody asked for callbacks (`--no-parent`). */
  leadSession?: RunLeadSession;
  waitingOn: RunWaitingOn;
  waitingSince: string;
  /** Time spent waiting on the lead in finished waits. */
  leadWaitMs: number;
  turnCount: number;
  steerCount: number;
  /** Start of the turn whose end was last counted, so a repeated observation counts once. */
  lastTurnId?: string;
  /** Start of the turn last seen running. */
  openTurnId?: string;
  /** Commands of the latest counted steers, so a repeated one counts once. */
  steerIds?: string[];
  /** Who sent the worker its last message. */
  lastSpeaker?: { label: string; at: string; sessionId?: string };
  /** The one reminder sent for the current wait. */
  leadReminderAt?: string;
  reviews?: RunLeadReview[];
  /** Set before a close stops the worker. From then on only the close moves the run. */
  closeStartedAt?: string;
  /** What was asked, and about which work. Recorded with `closeStartedAt`, for a retry. */
  closeIntent?: {
    prRef?: string;
    unsavedWork?: RunUnsavedWorkChoice;
    headSha: string;
    branch?: string;
    /** Git trees of the files and the index the choice was made about. */
    workTree: string;
    indexTree: string;
  };
  /** Without `closedAt`, a close that stopped before it finished. */
  close?: Omit<RunCloseRecord, 'closedAt'> & {
    closedAt?: string;
    /** The checkout is as the close wants it; only the run itself is left to end. */
    checkoutSettled?: true;
    /** The commit the checkout is left on. Absent when it stays on its branch for a PR. */
    targetSha?: string;
    /** Git trees of the files and the index the choice was made about. */
    workTree?: string;
    indexTree?: string;
  };
}

/** Built-in prepare profile: the git phase only. A pack may declare its own under this name. */
export const INTERACTIVE_PREPARE_PROFILE = 'interactive';

interface LeadDrivenRunShape {
  engineState?: { interactiveDev?: Partial<LeadDrivenRunState> };
}

export function isLeadDrivenRun(run: LeadDrivenRunShape | null | undefined): boolean {
  return run?.engineState?.interactiveDev?.leadDriven === true;
}

/** The run's lead state, or undefined for every other run. */
export function leadDrivenState(
  run: LeadDrivenRunShape | null | undefined,
): Partial<LeadDrivenRunState> | undefined {
  return isLeadDrivenRun(run) ? run?.engineState?.interactiveDev : undefined;
}

interface InteractiveCreateFields {
  flowType?: string;
  mode?: string;
  transport?: string;
  devInteractiveProfile?: string;
  prepareProfile?: string;
  completionPolicy?: string;
  lane?: string;
  parentSession?: RunLeadSession;
}

/** Why `interactive` cannot be combined with the rest of the request, or null. */
export function interactiveRunConflict(params: InteractiveCreateFields): string | null {
  const conflict = (flag: string, needs: string) =>
    `--interactive conflicts with ${flag}: a lead-driven run ${needs}.`;
  if (params.mode && params.mode !== 'interactive')
    return conflict(`--mode ${params.mode}`, 'is always interactive');
  if (params.flowType && params.flowType !== 'dev')
    return conflict(`--flow-type ${params.flowType}`, 'uses the dev flow');
  if (params.transport && params.transport !== 'native')
    return conflict(`--transport ${params.transport}`, 'needs the native transport');
  if (params.devInteractiveProfile && params.devInteractiveProfile !== 'lightweight')
    return conflict(
      `the ${params.devInteractiveProfile} dev profile`,
      'uses the lightweight profile',
    );
  if (params.completionPolicy === 'artifact-only')
    return conflict('an artifact-only completion policy', 'ends with `run close`');
  if (params.lane === 'comparison')
    return conflict('--lane comparison', 'is not an evaluation trial');
  return null;
}

export interface InteractiveRunDefaults {
  flowType: 'dev';
  mode: 'interactive';
  devInteractiveProfile: DevInteractiveProfile;
  transport: 'native';
  prepareProfile: string;
}

/** What `interactive` fills in. Throws on a conflicting request. */
export function interactiveRunDefaults(params: InteractiveCreateFields): InteractiveRunDefaults {
  const conflict = interactiveRunConflict(params);
  if (conflict) throw new Error(conflict);
  return {
    flowType: 'dev',
    mode: 'interactive',
    devInteractiveProfile: 'lightweight',
    transport: 'native',
    prepareProfile: params.prepareProfile ?? INTERACTIVE_PREPARE_PROFILE,
  };
}
