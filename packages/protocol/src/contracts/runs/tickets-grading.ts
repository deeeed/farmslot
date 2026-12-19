import type { DiffStat } from './artifacts.js';
import type { FlowType } from './flows.js';
import type { RunStatus } from './status.js';

export interface RunLink {
  label: string; // e.g. "Jira", "PR", "Issue"
  url: string;
}

/** A single ticket referenced by a PR (linked from PR body, commit trailers, etc.) */
export interface LinkedTicket {
  ref: string; // "PROJ-2863" or "owner/repo#123"
  url: string; // Deep link (Jira browse URL, GitHub issue URL)
  title: string; // Ticket title (empty if fetch failed)
  description: string; // Full description (empty if fetch failed)
  source: 'jira' | 'github';
  /** Fetched only because the PR body links it; derived again from the current body on each fetch. */
  fromPrBody?: boolean;
}

/** GitHub merge/integration signals for review-pr TASK context (informational). */
export interface PrIntegrationStatus {
  mergeable?: string;
  mergeStateStatus?: string;
  /** Operator/worker-facing summary — not a prepare gate. */
  note?: string;
}

export interface RunTicketRefresh {
  principalId: string;
  principalGeneration?: number;
  requestedAt: string;
  appliedAt?: string;
  supersededAt?: string;
  previousCriteria: string[];
  criteria: string[];
}

export interface RunTicketData {
  source: 'jira' | 'github' | 'both' | 'manual';
  issueType?: string; // Jira issue type: Bug, Task, Story, etc.
  title: string;
  description: string;
  acceptanceCriteria: string[];
  affectedArea: string;
  stepsToReproduce: string[];
  screenshots: string[];
  labels: string[];
  jiraKey?: string;
  githubIssue?: string;
  comments?: string[]; // Last 10 Jira comments, "Author (date): text" format
  /**
   * Tickets referenced by a PR (review-pr flow only).
   * Multiple keys are supported — PRs often fix several tickets at once.
   * Each entry is pre-fetched from its source so templates can render without
   * extra round-trips.
   */
  linkedTickets?: LinkedTicket[];
  /** GitHub merge state for review-pr — surfaced in TASK.md, never blocks prepare. */
  prIntegration?: PrIntegrationStatus;
}

export interface RunGrade {
  difficulty: 'low' | 'medium' | 'high' | 'extreme';
  rationale: string;
  modelRecommendation: string;
  score?: number;
}

export interface ProofTargetVerdict {
  id: string;
  target: string;
  verdict: 'pass' | 'fail' | 'not-applicable';
  note?: string;
}

export interface HumanGrade {
  recipe_semantic: 'good' | 'ok' | 'bad';
  reasoning: string;
  graded_by: string;
  graded_at: string;
  proof_target_verdicts?: ProofTargetVerdict[];
}

export const DEFAULT_GRADER_ID = 'unknown';

/** Local work retained before a checkout mutation; also used for ownerless work. */
export interface ParkedRunCommits {
  slotId: string;
  ref: string;
  branch: string;
  baseSha: string;
  headSha: string;
  /** The parked commits not on any remote, newest first. */
  commits: string[];
  parkedAt: string;
  kind?: 'commits' | 'worktree';
  purpose?: 'checkpoint' | 'prior-work';
  sourceHeadSha?: string;
  indexArchiveSha?: string;
  fingerprint?: string;
  operationKey?: string;
  repoKey?: string;
  metadataRef?: string;
  worktreeTreeSha?: string;
  /** Any ignored file in it was saved because a reset threatened it; never pruned as `ignored`. */
  ignoredVerified?: boolean;
  runId?: string;
  storageVersion?: number;
  prunedAt?: string;
  /** `ignored`: it held only gitignored files swept in with an untracked parent directory. */
  pruneReason?: 'age' | 'remote' | 'ignored';
}

export type RunStartRefSource =
  | { kind: 'manual' }
  | { kind: 'package'; packagePath: string }
  | { kind: 'merged-pr'; repo?: string; prNumber?: number }
  | { kind: 'git-ref'; repository?: string; ref?: string };

/**
 * The build on the slot when the run's worker started: installed by a pinned
 * prepare (`enforced`), or observed on an excluded eval trial. Analysis filters
 * comparison cells whose build does not match their start commit.
 */
export interface RunPrepareArtifact {
  kind: 'runway' | 'source';
  slotId: string;
  /** The start commit the build was installed for. */
  baseSha: string;
  /** Runway workflow run id; absent for a source build. */
  runId?: string;
  /**
   * Commit the installed build was made from: always set when `enforced`; an
   * observed record keeps it only when the slot reported a full commit.
   */
  revision?: string;
  platform: string;
  installedAt: string;
  /** True when prepare installed and verified it; false when it was only observed. */
  enforced: boolean;
}

export interface RunStartRefProvenance {
  requestedRef: string;
  resolvedSha?: string;
  resolvedAt?: string;
  source?: RunStartRefSource;
}

/**
 * Where a stacked run sits (ADR-040 stacked work). Present only on a dev/fix-bug
 * run whose work-graph node stacks on another node's published PR; every other
 * run leaves it unset and behaves as before.
 */
export interface RunStack {
  upstreamNodeId: string;
  upstreamRunId: string;
  /** Upstream PR head branch on origin. The work branch starts here and the PR targets it. */
  baseBranch: string;
  upstreamPrNumber: number;
  upstreamPrUrl?: string;
  /** Verified upstream commit, recorded by prepare or retained-run attachment. */
  resolvedSha?: string;
  /** Work-graph nodes stacked on this run, for the task brief. */
  downstream?: string[];
  /** Set once the upstream merged and the PR base moved to this branch. */
  retargetedTo?: string;
  /** The upstream PR's merge commit on that branch, recorded with `retargetedTo`. */
  upstreamMergeSha?: string;
  /** When Farmslot saw the upstream PR merge, kept here so it outlives the upstream run. */
  upstreamMergedAt?: string;
}

export interface SlotRunHistoryEntry {
  runId: string;
  familyId: string;
  status: RunStatus;
  flowType: FlowType;
  /** The run's domain, so a prepare-for-run from history can send it. */
  domain?: string;
  ticketOrPr: string;
  /** Covered Jira key union for compact history clients. */
  linkedTicketRefs?: string[];
  summary?: string;
  project: string;
  branch: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  durationMs?: number;
  runner: string | null;
  model: string | null;
  actualModel?: string;
  runnerSessionId?: string | null;
  runnerSessionPath?: string | null;
  taskFile: string | null;
  taskDir: string | null;
  artifactDir: string | null;
  /** PR opened or reviewed by this run, when known. Slot history uses this to keep historical workspace cards linkable. */
  prNumber: number | null;
  /** Best-known contribution diff summary from retained run metadata. Used by compact workspace clients without fetching the full run. */
  diffStat: DiffStat & { available: boolean };
  /** Number of retained before/after visual evidence pairs for compact slot-history clients. */
  visualPairCount: number;
  links?: RunLink[];
  runRecordPath: string;
  currentForSlot: boolean;
}
