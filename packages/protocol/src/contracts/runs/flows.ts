export const FLOW_TYPES = [
  'fix-bug',
  'review-pr',
  'qa',
  'dev',
  'pr-complete',
  'update-branch',
] as const;
export type FlowType = (typeof FLOW_TYPES)[number];
export const RUN_LANES = ['production', 'validation', 'comparison'] as const;
export type RunLane = (typeof RUN_LANES)[number];

/**
 * Read-only PR evaluation flows that do not mutate the target branch and write
 * into disjoint task directories (`review/` vs `qa/`), allowing one `review-pr`
 * and one `qa` run to execute concurrently on the same `(ticketOrPr, project)`.
 */
export const PARALLEL_READ_ONLY_FLOW_TYPES: ReadonlySet<FlowType> = new Set(['review-pr', 'qa']);

/**
 * Return true when two active runs with the given flow types may run
 * concurrently on the same `(ticketOrPr, project)`.
 *
 * Only distinct read-only flows (`review-pr` alongside `qa`) may overlap;
 * same-flow duplicates and any overlap involving a mutating flow stay blocked.
 */
export function canRunConcurrentlyOnSameTicket(
  incomingFlowType: FlowType,
  existingFlowType: FlowType,
): boolean {
  return (
    incomingFlowType !== existingFlowType &&
    PARALLEL_READ_ONLY_FLOW_TYPES.has(incomingFlowType) &&
    PARALLEL_READ_ONLY_FLOW_TYPES.has(existingFlowType)
  );
}

/**
 * Explicit branch-update strategy for the `update-branch` follow-up flow.
 * Kept off the flow name (the flow is "update this PR branch against its base";
 * how we do it is policy). Chained update-branch runs default to `rebase`;
 * `project-default` defers to the project's `merge_main_strategy` (ADR-042).
 * The worker resolves rebase-vs-merge against project force-push policy at
 * runtime and uses `--force-with-lease` for rebase pushes.
 */
export type BranchUpdateStrategy = 'rebase' | 'merge' | 'project-default';

export const BRANCH_UPDATE_STRATEGIES: readonly BranchUpdateStrategy[] = [
  'rebase',
  'merge',
  'project-default',
];

export function isBranchUpdateStrategy(value: unknown): value is BranchUpdateStrategy {
  return (
    typeof value === 'string' && (BRANCH_UPDATE_STRATEGIES as readonly string[]).includes(value)
  );
}

/**
 * Map legacy/persisted flow-type strings onto the current public {@link FlowType}
 * union. Applied at every load/migration boundary so pre-rename records (and any
 * legacy `feature` runs) never surface the old name in the UI:
 *   - `merge-main` → `update-branch` (branch-maintenance flow rename)
 *   - `feature`    → `dev`
 * Unknown values pass through unchanged so a genuinely new flow is not silently
 * rewritten.
 */
export function normalizeFlowType(value: string | null | undefined): FlowType {
  switch (value) {
    case 'merge-main':
      return 'update-branch';
    case 'feature':
      return 'dev';
    default:
      return (value ?? 'fix-bug') as FlowType;
  }
}

/**
 * Normalize a persisted CI-watch decision action id so pre-rename records
 * resolve to the current action without ever rendering the old label.
 * `dispatch-merge-main` → `dispatch-update-branch`; all other ids pass through.
 */
export function normalizeCiActionId(actionId: string): string {
  return actionId === 'dispatch-merge-main' ? 'dispatch-update-branch' : actionId;
}

export type DevInteractiveProfile = 'lightweight' | 'reviewed';

export const DEFAULT_DEV_INTERACTIVE_PROFILE: DevInteractiveProfile = 'lightweight';

export const DEV_INTERACTIVE_COMPLETION_ACTIONS = [
  'done-no-pr',
  'detect-pr-and-ci-watch',
  'link-pr-and-ci-watch',
  'link-pr-and-pr-complete',
  'run-review',
  'blocked',
  'failed',
  'abort',
] as const;
export type DevInteractiveCompletionAction = (typeof DEV_INTERACTIVE_COMPLETION_ACTIONS)[number];

export interface DevInteractiveActionRecord {
  action: DevInteractiveCompletionAction;
  source: 'operator';
  timestamp: string;
  reason?: string;
  prRef?: string;
}

/** Pipeline step names — single source of truth. Use these instead of string literals. */
export const PipelineSteps = {
  GRADE: 'grade',
  FIND_SLOT: 'find-slot',
  WRITE_TASK: 'write-task',
  PREPARE: 'prepare',
  DISPATCH: 'dispatch',
  MONITOR: 'monitor',
  REVIEW: 'review',
  COMPLETE: 'complete',
  HUMAN_GATE: 'human-gate',
  FINALIZE: 'finalize',
  CI_WATCH: 'ci-watch',
} as const;

export type PipelineStep = (typeof PipelineSteps)[keyof typeof PipelineSteps];

const S = PipelineSteps;

export const FLOW_STEPS: Record<FlowType, PipelineStep[]> = {
  qa: [S.FIND_SLOT, S.WRITE_TASK, S.PREPARE, S.DISPATCH, S.MONITOR, S.HUMAN_GATE, S.COMPLETE],
  'fix-bug': [
    S.FIND_SLOT,
    S.GRADE,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.HUMAN_GATE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'review-pr': [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.HUMAN_GATE,
    S.COMPLETE,
  ],
  dev: [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.HUMAN_GATE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'pr-complete': [
    S.FIND_SLOT,
    S.WRITE_TASK,
    S.PREPARE,
    S.DISPATCH,
    S.MONITOR,
    S.COMPLETE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
  'update-branch': [
    S.WRITE_TASK,
    S.DISPATCH,
    S.MONITOR,
    S.REVIEW,
    S.COMPLETE,
    S.FINALIZE,
    S.CI_WATCH,
  ],
};

/**
 * Worker report artifact filename(s) per flow type, ordered by preference.
 * The retrospective decision reads the first non-empty match.
 *
 * - `fix-bug` / `dev` workers write `pr-description.md` (PR body + run summary)
 * - `pr-complete` worker writes `comments-report.md` (triage table, replies, fix commit)
 * - `review-pr` worker writes `review.md` (verdict + line comments)
 *
 * Adding a new flow = add an entry. Adding a new artifact = prepend to the list.
 * Falls back to `report.md` for any flow not listed.
 */
export const FLOW_WORKER_REPORT_ARTIFACTS: Record<FlowType, string[]> = {
  qa: ['report.html', 'qa-report.md', 'report.md'],
  'fix-bug': ['pr-description.md', 'report.md'],
  'review-pr': ['review.md', 'report.md'],
  dev: ['pr-description.md', 'report.md'],
  'pr-complete': ['comments-report.md', 'report.md'],
  'update-branch': ['report.md'],
};

/** Default branch fallback. Projects should set `default_branch` in project.json. */
export const DEFAULT_BRANCH = 'main';

/** Default worker task directory (relative to repo root). Projects can override via `task_dir` in project.json. */
export const DEFAULT_TASK_DIR = '.task';

/**
 * `artifact-only`: the retained output is the result; nothing is published.
 * `hold-for-promotion`: the worker's commits are frozen locally with the retained output, and no
 * PR is created or changed until a person promotes the winner.
 */
export type RunCompletionPolicy = 'default' | 'artifact-only' | 'hold-for-promotion';

export function isRunCompletionPolicy(value: unknown): value is RunCompletionPolicy {
  return value === 'default' || value === 'artifact-only' || value === 'hold-for-promotion';
}

/** The run finishes on its retained output: the engine never pushes it or touches a PR. */
export function completesWithoutPublication(
  run: { completionPolicy?: RunCompletionPolicy } | null | undefined,
): boolean {
  return (
    run?.completionPolicy === 'artifact-only' || run?.completionPolicy === 'hold-for-promotion'
  );
}

/** Flows whose worker commits on a run-owned branch that a person can promote later. */
const HOLD_FOR_PROMOTION_FLOWS: readonly FlowType[] = ['dev', 'fix-bug'];

/** The refusal for a create, queue, preview or backlog request whose completion cannot be honored. */
export function runCompletionRequestError(
  params: Parameters<typeof pipelineReviewPolicyError>[0] & { mode?: string | null },
): string | null {
  const policy: unknown = params.completionPolicy;
  if (policy !== undefined && !isRunCompletionPolicy(policy))
    return `completionPolicy must be 'default', 'artifact-only' or 'hold-for-promotion', not ${JSON.stringify(policy)}.`;
  if (
    policy === 'hold-for-promotion' &&
    (!params.flowType || !HOLD_FOR_PROMOTION_FLOWS.includes(params.flowType))
  )
    return `completionPolicy hold-for-promotion is only for dev and fix-bug runs; ${params.flowType ?? 'flowless'} runs own no branch to promote.`;
  // An interactive or validation worker is not told to commit, and a person steers what it does.
  if (policy === 'hold-for-promotion' && params.mode && params.mode !== 'autonomous')
    return `completionPolicy hold-for-promotion is only for autonomous runs, not ${params.mode} ones.`;
  return pipelineReviewPolicyError(params);
}

/** `none`: the REVIEW step's pipeline code review does not run. Only for artifact-only dev runs. */
export type RunPipelineReviewPolicy = 'default' | 'none';

export function isRunPipelineReviewPolicy(value: unknown): value is RunPipelineReviewPolicy {
  return value === 'default' || value === 'none';
}

/** Flows whose artifact-only run closes on its retained output and never pushes. */
const PIPELINE_REVIEW_OFF_FLOWS: readonly FlowType[] = ['dev', 'fix-bug'];

/**
 * Why a run's pipeline review is off, or null when it runs. Only an artifact-only dev or fix-bug
 * run may turn it off: it closes on its retained output and never pushes or publishes.
 */
export function pipelineReviewOffReason(run: {
  pipelineReview?: RunPipelineReviewPolicy;
  completionPolicy?: RunCompletionPolicy;
  flowType?: FlowType;
}): string | null {
  return run.pipelineReview === 'none' &&
    run.completionPolicy === 'artifact-only' &&
    !!run.flowType &&
    PIPELINE_REVIEW_OFF_FLOWS.includes(run.flowType)
    ? 'Pipeline review is off for this artifact-only run (pipelineReview none).'
    : null;
}

/** The refusal for a create or preview request whose `pipelineReview` would not be honored as asked. */
export function pipelineReviewPolicyError(params: {
  pipelineReview?: unknown;
  completionPolicy?: RunCompletionPolicy;
  flowType?: FlowType;
  reviewSequence?: readonly unknown[];
  reviewPolicy?: unknown;
  engineState?: { evalExperiment?: unknown };
}): string | null {
  const policy = params.pipelineReview;
  if (policy === undefined || policy === 'default') return null;
  if (!isRunPipelineReviewPolicy(policy))
    return `pipelineReview must be 'default' or 'none', not ${JSON.stringify(policy)}.`;
  if (params.completionPolicy !== 'artifact-only')
    return 'pipelineReview none is only for artifact-only runs: set completionPolicy artifact-only.';
  if (!params.flowType || !PIPELINE_REVIEW_OFF_FLOWS.includes(params.flowType))
    return `pipelineReview none is only for dev and fix-bug runs; ${params.flowType ?? 'flowless'} runs push or publish, so they keep their review.`;
  if (params.reviewSequence?.length || params.reviewPolicy !== undefined)
    return 'pipelineReview none turns the review off; drop reviewSequence and reviewPolicy.';
  if (params.engineState?.evalExperiment)
    return 'pipelineReview none would skip the eval judge; an eval run keeps its review.';
  return null;
}

export const RUN_TAG_MAX_COUNT = 20;
export const RUN_TAG_MAX_LENGTH = 40;

export function normalizeRunTag(value: string): string {
  return value
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, RUN_TAG_MAX_LENGTH);
}

export function normalizeRunTags(values: readonly string[] | undefined | null): string[] {
  if (!values?.length) return [];
  const tags = new Set<string>();
  for (const raw of values) {
    const tag = normalizeRunTag(String(raw));
    if (tag) tags.add(tag);
    if (tags.size >= RUN_TAG_MAX_COUNT) break;
  }
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/**
 * The single contract for domain overlay names. A domain name lands in
 * fixture paths, sed replacement text (sync-fixtures.sh, which enforces the
 * same rule shell-side), and worker-template variant file names — so it is a
 * lowercase slug with no separators, no sed metacharacters, and no
 * leading/trailing punctuation. Validate at the entry point with
 * isValidDomainName; reject, never sanitize.
 */
export const DOMAIN_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export function isValidDomainName(value: string): boolean {
  return DOMAIN_NAME_RE.test(value);
}

/** Entry-point parse of an optional domain: trims, treats blank or null as unset, throws on a bad name. */
export function parseDomainName(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const domain = typeof value === 'string' ? value.trim() : undefined;
  if (domain === '') return undefined;
  if (domain === undefined || !isValidDomainName(domain)) {
    throw new Error(
      `Invalid domain: ${String(value)} — must be a lowercase slug (a-z, 0-9, '._-', no leading/trailing punctuation)`,
    );
  }
  return domain;
}
