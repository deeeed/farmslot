import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type {
  AcceptanceCriterionRef,
  CiCheckUpdatedPayload,
  CIWatchFixProgress,
  CIWatchFixTrigger,
  CIWatchPhase,
  DevInteractiveCompletionAction,
  FamilyObservabilityArtifact,
  PRStatus,
  RecipeRunArtifactGroup,
  Run,
  RunDecision,
  RunListRow,
  RunRecipeRunsForRunResult,
  RunStep,
  TaskOperation,
  TaskProgressResult,
  TaskProgressUpdatedPayload,
} from '@farmslot/protocol';
import {
  buildComparisonVariant,
  deriveRunLifecycleView,
  isTerminalRunStatus,
  resolveRunSlotId,
  shouldAcceptTaskProgressUpdate as shouldAcceptTaskProgressForActiveChecklist,
} from '@farmslot/protocol';
import { runActivityView } from '@farmslot/review-dispatch';

import { colors } from '../../styles/theme-tokens.js';
import { readFailureText } from '../../utils/resource-read-status.js';
import { artifactLightboxItem } from '../shared/artifact-lightbox-model.js';
import type { LightboxItem } from '../shared/media-lightbox-types.js';
import { desiredRecipeRunId } from '../shared/recipe-run-selection-model.js';
import type { ResourceQueryController } from '../shared/resource-query-controller.js';

import {
  collectRunEvidenceArtifacts,
  dispositionColor,
  dispositionLabel,
  isPipelineReviewStepFailure,
  isReviewStepOnlyFailure,
  runStatusColor,
} from './run-utils.js';

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

/** What Run Detail's header shows: values a run.list row carries, so a held row paints it. */
export interface RunDetailHeaderModel {
  ticketOrPr: string;
  /** The current activity ("reviewing · round 2"); absent when the status says it. */
  activityLabel: string | undefined;
  status: RunListRow['status'];
  disposition: RunListRow['metrics']['disposition'];
  summary: string | null;
}

/** The header from a run.list row or a full run: the same values from either. */
export function runDetailHeaderModel(run: RunListRow): RunDetailHeaderModel {
  return {
    ticketOrPr: run.ticketOrPr,
    activityLabel: runActivityView(run)?.label ?? deriveRunLifecycleView(run).activityLabel,
    status: run.status,
    disposition: run.metrics.disposition,
    summary: run.summary ?? null,
  };
}

export interface RunDetailHeaderBadges {
  statusLabel: string;
  statusColor: string;
  statusTitle: string | undefined;
  isActivityLabel: boolean;
  dispositionLabel: string;
  dispositionColor: string;
  dispositionTitle: string | undefined;
}

/**
 * Unambiguous status and disposition pills for Run Detail's header.
 * Prevents showing contradictory red `failed` + `fixed` pills when implementation
 * succeeded and only the review step failed.
 */
export function runDetailHeaderBadges(run: RunListRow): RunDetailHeaderBadges {
  const { activityLabel } = runDetailHeaderModel(run);
  const reviewOnlyFailure = isReviewStepOnlyFailure(run);
  const statusLabel = reviewOnlyFailure
    ? (activityLabel ?? 'Review failed')
    : (activityLabel ?? run.status);
  const statusColor = reviewOnlyFailure ? colors.statusWarn : runStatusColor(run.status);
  const rawDisposition = dispositionLabel(run.metrics.disposition);
  const isFixedWithReviewFailure = reviewOnlyFailure && run.metrics.disposition === 'fixed';
  return {
    statusLabel,
    statusColor,
    statusTitle: reviewOnlyFailure
      ? 'Only the review step failed; the implementation work is preserved'
      : activityLabel,
    isActivityLabel: Boolean(activityLabel || reviewOnlyFailure),
    dispositionLabel: isFixedWithReviewFailure ? 'impl: fixed' : rawDisposition,
    dispositionColor: isFixedWithReviewFailure
      ? colors.statusOk
      : dispositionColor(run.metrics.disposition),
    dispositionTitle: isFixedWithReviewFailure
      ? 'Implementation worker finished with disposition: fixed'
      : undefined,
  };
}

export function reviewTerminalUnavailableReason(
  run: Pick<Run, 'reviewWorkspace' | 'transport' | 'agentContexts' | 'status'>,
): string | null {
  if (!run.reviewWorkspace) return null;
  if (run.reviewWorkspace.cleanedAt) return 'The review worktree has been cleaned up.';
  if (
    run.transport === 'tmux' &&
    !run.agentContexts?.some(
      (context) => context.id === 'review' && context.promptDeliveryStartedAt,
    )
  )
    return run.status === 'failed' || run.status === 'blocked'
      ? 'The review failed before its terminal started. Retry the failed step to launch the reviewer.'
      : 'The reviewer terminal will be available after dispatch.';
  return null;
}

export function isActiveInteractiveDevRun(run: RunListRow): boolean {
  return run.flowType === 'dev' && run.mode === 'interactive' && !isTerminalRunStatus(run.status);
}

export function isInteractiveCompletionAwaitingOperator(run: RunListRow | undefined): boolean {
  if (!run || run.status !== 'paused' || !isActiveInteractiveDevRun(run)) return false;
  const monitor = run.steps.find((step) => step.name === 'monitor');
  return (
    monitor?.status === 'running' &&
    monitor.outputs?.awaitingOperator === true &&
    monitor.outputs?.reason === 'interactive-completion-operator-owned'
  );
}

export function canReplayRunSteps(
  run:
    | Pick<
        Run,
        'status' | 'decisions' | 'slotId' | 'steps' | 'agentContexts' | 'engineState' | 'output'
      >
    | null
    | undefined,
  actionsBlocked = false,
): boolean {
  if (!run || actionsBlocked) return false;
  if (run.engineState?.operatorForceCompleted || run.output?.closedAt) return false;
  if (isTerminalRunStatus(run.status)) return true;
  // A blocked or review-failed run is still live, so replay must re-enter its own slot.
  // Offering it after the slot was released only surfaces a backend reclaim failure.
  return (
    (run.status === 'blocked' || run.status === 'review-failed') &&
    !!resolveRunSlotId(run) &&
    !run.decisions.some((decision) => !decision.resolvedAt)
  );
}

/**
 * True when a run held in `review-failed` can retry its pipeline `review` step
 * directly on its retained slot (including invalid pipeline review artifacts where
 * `review` is `done` and later steps were skipped, while excluding publication-gate
 * failures where post-review steps have already started or failed).
 */
export function canRetryReviewStep(
  run:
    | Pick<
        Run,
        'status' | 'decisions' | 'slotId' | 'steps' | 'agentContexts' | 'engineState' | 'output'
      >
    | null
    | undefined,
  actionsBlocked = false,
): boolean {
  if (!run || actionsBlocked) return false;
  if (run.status !== 'review-failed') return false;
  if (run.engineState?.operatorForceCompleted || run.output?.closedAt) return false;
  if (!isPipelineReviewStepFailure(run)) return false;
  return !!resolveRunSlotId(run) && !run.decisions.some((decision) => !decision.resolvedAt);
}

export function pendingCITimeoutDecision(run: Pick<Run, 'decisions'>): RunDecision | null {
  return (
    run.decisions.find((decision) => decision.type === 'ci_ci_timeout' && !decision.resolvedAt) ??
    null
  );
}

export function shouldShowRunCiStatus(run: Pick<Run, 'decisions' | 'status' | 'steps'>): boolean {
  return (
    run.status === 'ci-watching' ||
    Boolean(run.steps.find((step) => step.name === 'ci-watch') && pendingCITimeoutDecision(run))
  );
}

export function isLiveTimeoutPrStatusAllGreen(
  prStatus: Pick<PRStatus, 'checkSummary'> | null,
): boolean {
  const summary = prStatus?.checkSummary;
  // Skipped checks count toward total but must not block recovery: green means
  // nothing failed, nothing still running, and at least one check passed.
  return Boolean(
    summary &&
    summary.total > 0 &&
    summary.passed > 0 &&
    summary.failed === 0 &&
    summary.pending === 0,
  );
}

export function runFamilyPrStatus(
  run: Pick<Run, 'familyId'>,
  runs: readonly Pick<Run, 'familyId' | 'prNumber'>[],
  prs: readonly PRStatus[],
): PRStatus | null {
  const familyRuns = runs.filter((candidate) => candidate.familyId === run.familyId);
  const prNumbers = [
    ...new Set(
      familyRuns
        .map((candidate) => candidate.prNumber)
        .filter((value): value is number => value != null),
    ),
  ];
  if (prNumbers.length === 0) return null;
  return prs.find((pr) => prNumbers.includes(pr.pr)) ?? null;
}

const LIVE_PROGRESS_STEPS = new Set(['monitor', 'review', 'ci-watch', 'human-gate']);

/**
 * Whether the run's worker is still working, for wording that says so.
 *
 * Stricter than `isTaskProgressRunActive`, which also counts a differing
 * active task file so progress keeps refreshing: a run cancelled or blocked
 * during a review fix keeps that file, and must not read as in progress.
 */
export function isRunWorking(
  run: Pick<Run, 'activeTaskFile' | 'status' | 'taskFile'> & {
    steps?: readonly Pick<RunStep, 'name' | 'status'>[];
  },
): boolean {
  if (isTerminalRunStatus(run.status) || run.status === 'blocked') return false;
  return isTaskProgressRunActive(run, { includeCompleting: true });
}

export function isTaskProgressRunActive(
  run: Pick<Run, 'activeTaskFile' | 'status' | 'taskFile'> & {
    steps?: readonly Pick<RunStep, 'name' | 'status'>[];
  },
  options: { includeCompleting?: boolean } = {},
): boolean {
  if (
    run.status === 'monitoring' ||
    run.status === 'paused' ||
    run.status === 'reviewing' ||
    run.status === 'human-gating' ||
    run.status === 'ci-watching' ||
    (options.includeCompleting === true && run.status === 'completing') ||
    Boolean(run.activeTaskFile && run.activeTaskFile !== run.taskFile)
  ) {
    return true;
  }
  return Boolean(
    run.status === 'blocked' &&
    run.steps?.some((step) => LIVE_PROGRESS_STEPS.has(step.name) && step.status === 'running'),
  );
}

export function hasActiveInlineCiFix(run: Pick<Run, 'steps'>): boolean {
  const ciStep = run.steps.find((step) => step.name === 'ci-watch');
  const ciOut = (ciStep?.outputs ?? {}) as Record<string, unknown>;
  return (
    ciOut.fixInProgress === true &&
    (ciOut.phase === 'fixing' || ciOut.phase === 'waiting_for_worker')
  );
}

/**
 * Does this progress update belong to the run on screen? A static review
 * workspace run (ADR-058) has no slot, and its progress publishes under an empty
 * slot id, so the comparison is on the pair rather than on a slot id that only a
 * slot run has.
 */
export function taskProgressUpdateTargetsRun(
  run: Pick<Run, 'id' | 'slotId' | 'reviewWorkspace'> | null,
  update: Pick<TaskProgressUpdatedPayload, 'slotId' | 'runId'>,
): boolean {
  if (!run || (!run.slotId && !run.reviewWorkspace)) return false;
  return (run.slotId ?? '') === update.slotId && update.runId === run.id;
}

export function shouldAcceptTaskProgressUpdate(
  run: Pick<Run, 'activeTaskFile' | 'taskFile'> | null,
  // `parentChecklist` travels on child-unit updates (ADR-060); the protocol rule
  // needs it to tell a live child from one whose parent checklist is settled.
  update: Pick<TaskProgressUpdatedPayload, 'contextId' | 'role' | 'parentChecklist'>,
): boolean {
  return shouldAcceptTaskProgressForActiveChecklist(run, update);
}

/**
 * The acceptance ledger as the run's task-progress read gives it: the error the panel names, and
 * whether the panel still waits for the ledger. A superseded read already has its reread queued,
 * so it is not named (readFailureText) and, with nothing held, the panel keeps waiting. A query
 * that does not belong to this workspace (undefined) is waited for.
 */
export function acceptanceLedgerRead(
  query: ResourceQueryController<TaskProgressResult> | undefined,
  now = Date.now(),
): { error: string | null; pending: boolean } {
  if (!query) return { error: null, pending: true };
  const { data } = query.state;
  const failure = readFailureText(query, now);
  return {
    error: failure ?? data?.acceptanceStatusError ?? null,
    pending: !data && !failure,
  };
}

export interface RunEvidenceLightboxItem {
  url: string;
  path: string;
  purpose: string;
  caption: string;
  sha256?: string;
  timelinePath?: string;
  timelineUnavailableReason?: string;
  resolveArtifactUrl?: (path: string) => string;
  viewUrl?: string;
  evidenceModel?: EvidenceReviewModel;
}

export function runEvidenceLightboxItems(
  artifacts: readonly FamilyObservabilityArtifact[],
  artifactUrl: (artifact: FamilyObservabilityArtifact) => string,
): RunEvidenceLightboxItem[] {
  return artifacts.map((artifact) => ({
    ...artifactLightboxItem(artifact, artifactUrl),
    viewUrl: `#run/${artifact.runId}?artifactRun=${encodeURIComponent(artifact.runId)}&artifact=${encodeURIComponent(artifact.path)}`,
    caption: [
      artifact.stepName ? `step ${artifact.stepName}` : '',
      artifact.source.replace(/-/g, ' '),
    ]
      .filter(Boolean)
      .join(' · '),
  }));
}

/** Purpose shown for an acceptance evidence file the run's artifact list does not carry. */
export const ACCEPTANCE_EVIDENCE_PURPOSE = 'acceptance-evidence';

/**
 * Lightbox items for one acceptance criterion's evidence, in the criterion's order.
 * A file the run already lists keeps its step and source caption; one it doesn't
 * (a ledger path outside the manifest) is served from the run's artifact endpoint
 * all the same. Every caption leads with the criterion, so the viewer says which
 * claim the file backs.
 */
export function acceptanceEvidenceLightboxItems(args: {
  runId: string;
  familyId: string;
  criterion: AcceptanceCriterionRef;
  evidenceModel?: EvidenceReviewModel;
  evidence: readonly string[];
  runArtifacts: readonly FamilyObservabilityArtifact[];
  artifactUrl: (artifact: FamilyObservabilityArtifact) => string;
}): RunEvidenceLightboxItem[] {
  const byPath = new Map(args.runArtifacts.map((artifact) => [artifact.path, artifact]));
  const artifacts = args.evidence.map(
    (path): FamilyObservabilityArtifact =>
      byPath.get(path) ?? {
        runId: args.runId,
        familyId: args.familyId,
        path,
        purpose: ACCEPTANCE_EVIDENCE_PURPOSE,
        source: 'task-artifact',
      },
  );
  const criterion = [args.criterion.id, args.criterion.text].filter(Boolean).join(' · ');
  return runEvidenceLightboxItems(artifacts, args.artifactUrl).map((item) => ({
    ...item,
    ...(args.evidenceModel
      ? {
          evidenceModel: args.evidenceModel,
          resolveArtifactUrl: (path: string) => args.artifactUrl({ ...artifacts[0]!, path }),
        }
      : {}),
    caption: [criterion, item.caption].filter(Boolean).join(' — '),
  }));
}

export const RUN_OUTPUT_SCOPE = 'Run output';

/** What the run's evidence lightbox shows: its items, the open one, and which set they are. */
export interface EvidenceLightboxSelection {
  items: LightboxItem[];
  index: number;
  /** The lightbox scope label. */
  scope: string;
  /** Set for one criterion's evidence; written to the URL as `artifactAc`. */
  criterionId: string | null;
}

/** The run's own artifacts: the Evidence tab and a plain `artifact=` link. */
export function runOutputEvidenceSelection(
  artifacts: readonly FamilyObservabilityArtifact[],
  index: number,
  artifactUrl: (artifact: FamilyObservabilityArtifact) => string,
): EvidenceLightboxSelection {
  return {
    items: runEvidenceLightboxItems(artifacts, artifactUrl),
    index,
    scope: RUN_OUTPUT_SCOPE,
    criterionId: null,
  };
}

/** One acceptance criterion's evidence files, opened at `index`. */
export function acceptanceEvidenceSelection(
  args: Parameters<typeof acceptanceEvidenceLightboxItems>[0] & {
    index: number;
    initialTraceIndex?: number;
    initialTracePhase?: 'start' | 'end';
  },
): EvidenceLightboxSelection {
  const items: LightboxItem[] = acceptanceEvidenceLightboxItems(args);
  if (args.initialTraceIndex !== undefined && items[args.index]) {
    items[args.index] = {
      ...items[args.index]!,
      initialTraceIndex: args.initialTraceIndex,
      ...(args.initialTracePhase ? { initialTracePhase: args.initialTracePhase } : {}),
    };
  }
  return {
    items,
    index: args.index,
    scope: `${args.criterion.id} evidence`,
    criterionId: args.criterion.id,
  };
}

/**
 * What an `artifact=` link opens. With `artifactAc` and a criterion that still
 * lists the file, that criterion's evidence, so a reload or shared link reopens
 * the set it was written from; pending while that criterion has not loaded;
 * otherwise the run's own artifacts, or why not.
 */
export function resolveEvidenceLightboxLink(args: {
  path: string;
  criterionId: string | null;
  acceptanceRows: ReadonlyArray<AcceptanceCriterionRef & { evidence: readonly string[] }>;
  runId: string;
  familyId: string;
  runArtifacts: readonly FamilyObservabilityArtifact[];
  artifactUrl: (artifact: FamilyObservabilityArtifact) => string;
  progress: { loaded: boolean; runActive: boolean };
  /** The read that carries the acceptance data is still in flight. */
  acceptancePending?: boolean;
}):
  | EvidenceLightboxSelection
  | { unavailable: { path: string; reason: string } }
  | { pending: true } {
  const row = args.criterionId
    ? args.acceptanceRows.find((candidate) => candidate.id === args.criterionId)
    : undefined;
  // Until the criterion's rows arrive, falling back would flash the run output
  // or a "cannot open" notice for a link that resolves a moment later.
  if (args.criterionId && !row && args.acceptancePending) return { pending: true };
  const acIndex = row ? row.evidence.indexOf(args.path) : -1;
  if (row && acIndex >= 0) {
    return acceptanceEvidenceSelection({
      ...args,
      criterion: row,
      evidence: row.evidence,
      index: acIndex,
    });
  }
  const lookup = locateEvidenceArtifact(args.runArtifacts, args.path, args.progress);
  if ('unavailable' in lookup) return lookup;
  return runOutputEvidenceSelection(args.runArtifacts, lookup.index, args.artifactUrl);
}

export function buildRunDiagnosisPrompt(run: Run): string {
  const failedSteps = run.steps.filter((step) => step.status === 'failed').map((step) => step.name);
  const slotId = resolveRunSlotId(run);
  return [
    `Why did run ${run.id} fail?`,
    `Ticket or PR: ${run.ticketOrPr}`,
    `Flow: ${run.flowType}`,
    slotId ? `Slot: ${slotId}` : '',
    run.error ? `Run error: ${run.error}` : '',
    failedSteps.length ? `Failed steps: ${failedSteps.join(', ')}` : '',
    'Call propose_run_recovery first, then use gateway evidence only if deeper detail is needed.',
    'Show the proposal finding, evidence, confidence, inference notes, and read-only next steps.',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Build a `#dispatch?lane=comparison&...` href that prefills the wizard for
 * forking a comparison-lane sibling of this run. Baseline runner/model are
 * included when known so the operator starts from the same engine and can
 * still switch before dispatch.
 */
export function buildRerunAlongsideHref(run: RunListRow, hash?: string): string {
  const params = new URLSearchParams();
  params.set('flow', run.flowType);
  params.set('ticket', run.ticketOrPr);
  params.set('project', run.project);
  params.set('lane', 'comparison');
  params.set('familyId', run.familyId);
  params.set('parentRunId', run.id);
  if (run.transport) params.set('transport', run.transport);
  const runner = run.metrics?.runner;
  const model = run.metrics?.model;
  if (runner) params.set('runner', runner);
  if (model) params.set('model', model);
  const variant = buildComparisonVariant(runner, model);
  if (variant) params.set('variant', variant);
  const sourceHash = hash ?? (typeof location !== 'undefined' ? location.hash : '');
  const hashQuery = sourceHash.includes('?') ? sourceHash.slice(sourceHash.indexOf('?') + 1) : '';
  const hashParams = new URLSearchParams(hashQuery);
  const machines = hashParams.get('machines');
  if (machines) params.set('machines', machines);
  return `#dispatch?${params.toString()}`;
}

export { canLaunchComparisonSibling } from './run-selector-model.js';

export function runDetailDesiredRecipeRunId(input: {
  recipeRuns: readonly Pick<RecipeRunArtifactGroup, 'id'>[];
  pendingRecipeRunId: string;
  currentRecipeRunId: string;
  gatewaySelectedRecipeRunId: string | null;
}): string {
  return desiredRecipeRunId(input.recipeRuns, [
    input.pendingRecipeRunId,
    input.currentRecipeRunId,
    input.gatewaySelectedRecipeRunId,
  ]);
}

/** A named review attempt stays pending while its own recipe read loads. */
export function recipeReviewLinkFailure(
  query: Pick<ResourceQueryController<RunRecipeRunsForRunResult>, 'state' | 'failingSince'>,
  attempt: string,
  frozen: boolean,
  now: number,
): string | undefined {
  const failure = readFailureText(query, now);
  if (failure) return `Could not load the recipe attempt in this review link. ${failure}`;
  const { state } = query;
  if (
    state.status === 'ready' &&
    state.data &&
    (frozen || !state.data.recipeRuns.some(({ id }) => id === attempt))
  )
    return 'The recipe attempt in this review link is unavailable.';
  return undefined;
}

export interface InteractiveDevActionModel {
  action: DevInteractiveCompletionAction;
  label: string;
  title: string;
  tone: 'primary' | 'muted' | 'danger';
}

export const INTERACTIVE_DEV_ACTIONS: readonly InteractiveDevActionModel[] = [
  {
    action: 'done-no-pr',
    label: 'Done no PR',
    title: 'Finish this dev task without PR or CI-watch.',
    tone: 'primary',
  },
  {
    action: 'detect-pr-and-ci-watch',
    label: 'Detect PR + CI',
    title: 'Find the PR from this run branch and start CI-watch.',
    tone: 'muted',
  },
  {
    action: 'link-pr-and-ci-watch',
    label: 'Link PR + CI',
    title: 'Link a PR ref manually and start CI-watch.',
    tone: 'muted',
  },
  {
    action: 'link-pr-and-pr-complete',
    label: 'PR Complete',
    title: 'Link a PR and start a pr-complete follow-up run.',
    tone: 'muted',
  },
  {
    action: 'run-review',
    label: 'Review',
    title: 'Run or replay review before finishing.',
    tone: 'muted',
  },
  {
    action: 'blocked',
    label: 'Blocked',
    title: 'Mark this interactive dev task blocked.',
    tone: 'muted',
  },
  {
    action: 'failed',
    label: 'Failed',
    title: 'Mark this interactive dev task failed.',
    tone: 'danger',
  },
  {
    action: 'abort',
    label: 'Abort',
    title: 'Cancel this interactive dev task.',
    tone: 'danger',
  },
];

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNullableString(value: unknown): string | null | undefined {
  return value === null || typeof value === 'string' ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

interface PersistedCiSummary {
  passed?: number;
  failed?: number;
  pending?: number;
  skipped?: number;
  total?: number;
}

interface PersistedCiTimelineEntry {
  status?: string;
  detail?: string;
  timestamp?: string;
}

interface PersistedCiWatchOutputs {
  checkSummary?: PersistedCiSummary;
  checkTimeline: PersistedCiTimelineEntry[];
  result?: string;
  passedNames: string[];
  failedNames: string[];
  pendingNames: string[];
  pollCount: number;
  pollIntervalMs?: number;
  lastCheckedAt?: string;
  phase?: CIWatchPhase;
  fixInProgress?: boolean;
  fixTrigger?: CIWatchFixTrigger;
  fixProgress?: CIWatchFixProgress;
  activeTaskFile?: string | null;
  nextPollAt?: string | null;
  lastSignalAt?: string | null;
  dedupReason?: string | null;
  lastFixCommitSha?: string | null;
  timeoutWindowStartedAt?: string;
  lastProgressAt?: string;
  lastProgressReason?: string;
  inlineFixAttempts?: number;
  inlineFixTotalAttempts?: number;
}

const CI_WATCH_PHASES = new Set<string>([
  'polling',
  'deduped',
  'fixing',
  'waiting_for_worker',
  'blocked',
  'decision_required',
  'done',
]);

function readCiWatchPhase(value: unknown): CIWatchPhase | undefined {
  return typeof value === 'string' && CI_WATCH_PHASES.has(value)
    ? (value as CIWatchPhase)
    : undefined;
}

function readCiFixTrigger(value: unknown): CIWatchFixTrigger | undefined {
  // Persisted ci-watch outputs are an untyped Record bag, but the UI should only
  // surface protocol-owned fix trigger values. Unknown legacy strings are
  // intentionally dropped so downstream status badges do not normalize shape drift.
  if (value === null || value === 'failed_checks' || value === 'bot_comments') return value;
  return undefined;
}

function readCiFixProgress(value: unknown): CIWatchFixProgress | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  const completed = record.completed;
  const total = record.total;
  if (typeof completed !== 'number' || typeof total !== 'number') return undefined;
  const currentLabel = optionalNullableString(record.currentLabel);
  return currentLabel === undefined ? { completed, total } : { completed, total, currentLabel };
}

function readCiSummary(value: unknown): PersistedCiSummary | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  return {
    passed: optionalNumber(record.passed),
    failed: optionalNumber(record.failed),
    pending: optionalNumber(record.pending),
    skipped: optionalNumber(record.skipped),
    total: optionalNumber(record.total),
  };
}

function readCiTimeline(value: unknown): PersistedCiTimelineEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(recordValue)
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({
      status: optionalString(entry.status),
      detail: optionalString(entry.detail),
      timestamp: optionalString(entry.timestamp),
    }));
}

export function readCiWatchOutputs(
  outputs: RunStep['outputs'] | undefined,
): PersistedCiWatchOutputs | null {
  if (!outputs) return null;
  const hasFailedNamesField = Array.isArray(outputs.failedNames);
  return {
    checkSummary: readCiSummary(outputs.checkSummary),
    checkTimeline: readCiTimeline(outputs.checkTimeline),
    result: optionalString(outputs.result),
    passedNames: stringList(outputs.passedNames),
    failedNames: hasFailedNamesField
      ? stringList(outputs.failedNames)
      : stringList(outputs.failedChecks),
    pendingNames: stringList(outputs.pendingNames),
    pollCount: Number(outputs.pollCount ?? 0),
    pollIntervalMs: optionalNumber(outputs.pollIntervalMs),
    lastCheckedAt: optionalString(outputs.lastCheckedAt),
    phase: readCiWatchPhase(outputs.phase),
    fixInProgress: optionalBoolean(outputs.fixInProgress),
    fixTrigger: readCiFixTrigger(outputs.fixTrigger),
    fixProgress: readCiFixProgress(outputs.fixProgress),
    activeTaskFile: optionalNullableString(outputs.activeTaskFile),
    nextPollAt: optionalNullableString(outputs.nextPollAt),
    lastSignalAt: optionalNullableString(outputs.lastSignalAt),
    dedupReason: optionalNullableString(outputs.dedupReason),
    lastFixCommitSha: optionalNullableString(outputs.lastFixCommitSha),
    timeoutWindowStartedAt: optionalString(outputs.timeoutWindowStartedAt),
    lastProgressAt: optionalString(outputs.lastProgressAt),
    lastProgressReason: optionalString(outputs.lastProgressReason),
    inlineFixAttempts: optionalNumber(outputs.inlineFixAttempts),
    inlineFixTotalAttempts: optionalNumber(outputs.inlineFixTotalAttempts),
  };
}

export function persistedCiStatusFromRun(run: Run): CiCheckUpdatedPayload | null {
  const ciStep = run.steps.find((step) => step.name === 'ci-watch');
  const out = readCiWatchOutputs(ciStep?.outputs);
  if (!out) return null;

  const storedSummary = out.checkSummary;
  const timeline = out.checkTimeline;
  const latest = timeline.length > 0 ? timeline[timeline.length - 1] : null;
  const statusLine = latest?.status ?? '';
  const match = /(\d+)\/(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+pending/i.exec(statusLine);
  const passed = storedSummary?.passed ?? (match ? Number(match[1]) : 0);
  const total = storedSummary?.total ?? (match ? Number(match[2]) : 0);
  const failed = storedSummary?.failed ?? (match ? Number(match[3]) : 0);
  const pending = storedSummary?.pending ?? (match ? Number(match[4]) : 0);
  // The regexed status line has no skipped figure; only stored summaries carry it.
  const skipped = storedSummary?.skipped;

  return {
    runId: run.id,
    prNumber: run.prNumber ?? 0,
    checkSummary: { passed, failed, pending, total, ...(skipped !== undefined ? { skipped } : {}) },
    recommendation: latest?.detail ?? (out.result ? `Result: ${out.result}` : ''),
    passedNames: out.passedNames,
    failedNames: out.failedNames,
    pendingNames: out.pendingNames,
    pollCount: Number(out.pollCount ?? 0),
    pollIntervalMs: typeof out.pollIntervalMs === 'number' ? out.pollIntervalMs : undefined,
    lastCheckedAt: typeof out.lastCheckedAt === 'string' ? out.lastCheckedAt : undefined,
    phase: out.phase,
    fixInProgress: out.fixInProgress,
    fixTrigger: out.fixTrigger,
    fixProgress: out.fixProgress,
    activeTaskFile: out.activeTaskFile,
    nextPollAt: out.nextPollAt,
    lastSignalAt: out.lastSignalAt,
    dedupReason: out.dedupReason,
    lastFixCommitSha: out.lastFixCommitSha,
    timeoutWindowStartedAt: out.timeoutWindowStartedAt,
    lastProgressAt: out.lastProgressAt,
    lastProgressReason: out.lastProgressReason,
  };
}

/** Run evidence plus each worker command's task-local log, the files a run-detail link may open. */
export function runArtifactsWithOperationLogs(
  run: Run,
  operations: readonly TaskOperation[],
): FamilyObservabilityArtifact[] {
  const artifacts = collectRunEvidenceArtifacts(run);
  for (const operation of operations) {
    if (!artifacts.some((entry) => entry.path === operation.logPath)) {
      artifacts.push({
        runId: run.id,
        familyId: run.familyId,
        path: operation.logPath,
        purpose: 'other',
        source: 'task-artifact',
      });
    }
  }
  return artifacts;
}

export type EvidenceArtifactLookup =
  | { index: number }
  | { unavailable: { path: string; reason: string } };

/**
 * Where an artifact link points among the run's files. A link that cannot be
 * opened gets a reason the page shows; it never resolves to nothing.
 */
export function locateEvidenceArtifact(
  artifacts: readonly FamilyObservabilityArtifact[],
  path: string,
  progress: {
    /** A worker-progress snapshot with its operations is loaded. */
    loaded: boolean;
    /** The run is active, so run detail keeps fetching worker progress. */
    runActive: boolean;
  },
): EvidenceArtifactLookup {
  const index = artifacts.findIndex((candidate) => candidate.path === path);
  if (index >= 0) return { index };
  const operationLog = path.startsWith('artifacts/operations/');
  return {
    unavailable: {
      path,
      reason:
        operationLog && !progress.loaded && progress.runActive
          ? 'worker progress has not loaded yet; the log opens when it arrives.'
          : operationLog && !progress.loaded
            ? 'this run has finished and its worker progress is not loaded here; select the monitor step to list its command logs.'
            : "it is not among this run's evidence files or worker command logs.",
    },
  };
}

/**
 * The step file a step-owned artifact link (`artifactView=step`) points at, so
 * the step inspector can reopen it after a reload or from a shared URL. Null
 * when the link is not the inspector's to answer.
 */
export function locateStepArtifact(
  selection: { artifactRun: string | null; artifact: string | null; artifactView: string | null },
  stepArtifacts: readonly FamilyObservabilityArtifact[],
  context: {
    runId: string | undefined;
    stepName: string;
    /** The step the URL names; a file opened from another step is not this one's. */
    urlStepName?: string | null;
  },
): EvidenceArtifactLookup | null {
  if (selection.artifactView !== 'step' || !selection.artifact) return null;
  if (context.urlStepName && context.urlStepName !== context.stepName) return null;
  if (selection.artifactRun && context.runId && selection.artifactRun !== context.runId)
    return null;
  const index = stepArtifacts.findIndex((candidate) => candidate.path === selection.artifact);
  if (index >= 0) return { index };
  return {
    unavailable: {
      path: selection.artifact,
      reason: `it is not among the ${context.stepName} step's files.`,
    },
  };
}
