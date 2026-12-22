// Shared types and pure admission validators for run creation & planning.
import { isDeepStrictEqual } from 'node:util';

import {
  canRunConcurrentlyOnSameTicket,
  captureQaAfterReview,
  type ExecutionTemplateReference,
  isSettledBlockedRun,
  isTerminalRunStatus,
  parseGitHubRef,
  type QaInput,
  type QaProfileSelection,
  type QueueItem,
  ReviewQaConfigurationError,
  type ReviewQaDispatchSelection,
  type Run,
  type RunCreateParams,
  type RunOrigin,
  type SafetyTier,
} from '@farmslot/protocol';

import type { RunSkillsSourceOverride } from '../../host-services/skills-source-override.js';
import type { captureDirectReviewPublication } from '../../review-publication/direct.js';
import type { ReviewWorkspaceAdmission } from '../../review-workspaces/admission.js';
import type { resolveDirectWorkflowDefaults } from '../../review-workspaces/direct-defaults.js';
import type {
  StaticReviewDelegation,
  StaticReviewOwner,
} from '../../security/native-worker-owner.js';
import type { SourceCreationSeal } from '../../sources/runtime.js';

export type RunEmit = (event: string, payload: unknown) => void;

export interface QueuedQaExpectation {
  profileId: string;
  templateId: string;
  inputs: Record<string, QaInput>;
  profile?: QaProfileSelection['profile'];
}

export interface RunCreateInternalOptions {
  sourcePlanningPurpose?: 'run' | 'preview' | 'queue';
  /** Static-review delegation: only live admin RPCs and stamped queue rows set it. */
  reviewDelegation?: StaticReviewDelegation;
  /** ADR-080 Part A: Verified native session origin stamped once by the run.create handler. */
  origin?: RunOrigin;
  sourceCallerRequest?: RunCreateParams;
  sourceCreationSeal?: SourceCreationSeal;
  /** Reserved by source planning, never accepted from the wire. */
  sourceCreationRunId?: string;
  sourceCreationPins?: import('../../sources/authority.js').PreparedSourcePins;
  /** Revalidate an existing provisional run without treating it as a competing dispatch. */
  replanningRunId?: string;
  /** eval.trial.start already ran the native-coverage gate for this pinned run. */
  nativeCoverageAdmitted?: true;
  /** Carry and verify the original Skills override binding across source replans. */
  expectedSkillsSourceOverride?: RunSkillsSourceOverride;
  prWork?: Run['prWork'];
  expectedQa?: QueuedQaExpectation;
  /** Shared per request so candidate-slot planning reads retained prior QA once. */
  priorQaResolver?: typeof import('../../qa/lineage.js').resolvePriorQaRun;
  reviewQaContract?: import('@farmslot/protocol').ReviewQaContract;
  workflowExecution?: import('@farmslot/protocol').PRExecutionProfile;
  beforeCreateAsync?: () => Promise<void>;
  /** Bound the wait for a running storage reclamation; omitted waits until it ends. */
  storageWaitMs?: number;
  expectedExecutionTemplate?: ExecutionTemplateReference;
  /**
   * Called synchronously immediately before durable store createRun.
   * Used by the dispatch queue claim protocol to re-validate exclusive
   * ownership after runCreate's own awaits (config/ticket/template work).
   */
  beforeCreate?: () => void;
  /**
   * When true, await the run JSON write before returning so queue handoff can
   * drop the row only after create is on disk (crash-safe claim protocol).
   */
  awaitPersist?: boolean;
  /**
   * Called synchronously immediately after in-memory createRun, before any
   * awaitPersist. Queue dispatch stamps runId on the claim row here so concurrent
   * cancel/replay cannot treat the row as reclaimable mid-persist.
   */
  afterCreateSync?: (run: Run) => void;
  /**
   * Optional async barrier after afterCreateSync and before persistRunNow when
   * awaitPersist is set. Queue handoff uses this to await a durable queue stamp
   * so a crash mid-run-persist still leaves a stamped row for restart reconcile.
   */
  durableStamp?: (run: Run) => void | Promise<void>;
}

export interface RunCreationPlan {
  priorQa?: Run['priorQa'];
  params: RunCreateParams;
  /** The runner dispatch uses when `params` names none. */
  projectRunner?: string;
  workflowExecution: Awaited<ReturnType<typeof resolveDirectWorkflowDefaults>>['execution'];
  reviewQa: ReviewQaDispatchSelection | undefined;
  qaAfterReview: ReturnType<typeof captureQaAfterReview> | undefined;
  directReviewPublication: ReturnType<typeof captureDirectReviewPublication> | undefined;
  executionTemplateSnapshot: ExecutionTemplateReference | undefined;
  skillsSourceOverride?: RunSkillsSourceOverride;
  workspaceAdmission: ReviewWorkspaceAdmission | undefined;
  staticReviewOwner: StaticReviewOwner | undefined;
}

function sameTicketOrPr(a: string, b: string): boolean {
  if (a === b) return true;
  const refA = parseGitHubRef(a);
  const refB = parseGitHubRef(b);
  return Boolean(
    refA &&
    refB &&
    refA.number === refB.number &&
    refA.repo.toLowerCase() === refB.repo.toLowerCase(),
  );
}

type DuplicateGuardParams = Pick<
  RunCreateParams,
  | 'priorQaRunId'
  | 'ticketOrPr'
  | 'project'
  | 'flowType'
  | 'lane'
  | 'variant'
  | 'familyId'
  | 'parentRunId'
  | 'completionPolicy'
  | 'startRef'
  | 'startRefSource'
  | 'replaceFailed'
>;

/** Active runs on this ticket/PR and project, less a warm QA retry's settled predecessor. */
function sameTicketRuns(params: DuplicateGuardParams, existing: Run[]): Run[] {
  return existing.filter(
    (r) =>
      sameTicketOrPr(r.ticketOrPr, params.ticketOrPr) &&
      r.project === params.project &&
      !(
        params.flowType === 'qa' &&
        r.flowType === 'qa' &&
        params.priorQaRunId &&
        (r.status === 'failed' || isSettledBlockedRun(r))
      ),
  );
}

/** The production-lane runs this create may not run beside: the one duplicate predicate. */
function blockingRuns(params: DuplicateGuardParams, existing: Run[]): Run[] {
  return sameTicketRuns(params, existing).filter(
    (r) => !canRunConcurrentlyOnSameTicket(params.flowType, r.flowType),
  );
}

/**
 * The runs a `replaceFailed` create archives: every run that would block it, all settled
 * `failed`. Any other blocking run, or a comparison lane, refuses the replace. Read-only.
 */
export function failedRunsToReplace(params: DuplicateGuardParams, existing: Run[]): Run[] {
  if (params.lane === 'comparison') {
    throw new Error('replaceFailed applies to production runs, not comparison lanes.');
  }
  const blocking = blockingRuns(params, existing);
  const kept = blocking.find((r) => r.status !== 'failed');
  if (kept) {
    throw new Error(
      `Cannot replace ${kept.id.slice(0, 8)} for ${params.ticketOrPr}: only failed runs are replaced, and it is ${kept.status}. ${isTerminalRunStatus(kept.status) ? 'Archive it first.' : 'Cancel it first.'}`,
    );
  }
  return blocking;
}

/** With `replaceFailed`, settled failed blockers pass: the create archives them after planning. */
export function assertDuplicateRunAllowed(params: DuplicateGuardParams, existing: Run[]): void {
  if (params.replaceFailed) {
    failedRunsToReplace(params, existing);
    return;
  }
  const sameTicket = sameTicketRuns(params, existing);
  if (sameTicket.length === 0) return;
  if (params.lane !== 'comparison') {
    const [duplicate] = blockingRuns(params, existing);
    if (!duplicate) return;
    throw new Error(
      `Active run already exists for ${params.ticketOrPr}: ${duplicate.id.slice(0, 8)} (status=${duplicate.status}). ${isTerminalRunStatus(duplicate.status) ? 'Archive it first.' : 'Cancel it first.'}`,
    );
  }
  if (!params.familyId) {
    throw new Error('Comparison lane duplicates require an explicit familyId.');
  }
  const conflicting = sameTicket.find((r) => {
    if (r.lane === 'comparison') {
      return r.familyId !== params.familyId || (r.variant ?? null) === (params.variant ?? null);
    }
    if (
      r.lane === 'production' &&
      (canRunConcurrentlyOnSameTicket(params.flowType, r.flowType) ||
        r.id === params.familyId ||
        r.id === params.parentRunId ||
        (r.familyId === params.familyId && r.id === r.familyId))
    ) {
      return false;
    }
    return true;
  });
  if (conflicting) {
    throw new Error(
      `Comparison duplicate blocked for ${params.ticketOrPr}: conflicting active run ${conflicting.id.slice(0, 8)} ` +
        `(lane=${conflicting.lane}, family=${conflicting.familyId.slice(0, 8)}, variant=${conflicting.variant ?? 'none'}).`,
    );
  }
}

/**
 * Resolve the run's safety tier from dispatch params and project policy.
 * Runner-level fallback is applied later in createRun once the runner is known.
 * Pure helper — exported for unit testing.
 */
export function resolveCreateSafetyTier(
  paramsTier: SafetyTier | undefined,
  projectDefault: SafetyTier | undefined,
): SafetyTier | undefined {
  return paramsTier ?? projectDefault;
}

/** Internal handoff metadata is captured from the validated queue row, never RPC input. */
export function queuedQaExpectation(
  item: Pick<QueueItem, 'flowType' | 'qaProfileId' | 'executionTemplateId' | 'qaInputs'>,
): QueuedQaExpectation | undefined {
  if (item.flowType !== 'qa') return undefined;
  if (!item.qaProfileId || !item.executionTemplateId || item.qaInputs === undefined)
    throw new ReviewQaConfigurationError(
      'Queued QA lacks its admitted profile, template or inputs',
    );
  return {
    profileId: item.qaProfileId,
    templateId: item.executionTemplateId,
    inputs: structuredClone(item.qaInputs),
  };
}

export function assertExpectedQaSelection(
  current: ReviewQaDispatchSelection | undefined,
  expected: QueuedQaExpectation | undefined,
): void {
  if (!expected) return;
  if (
    current?.flowType !== 'qa' ||
    current.qa.profile.id !== expected.profileId ||
    current.qa.profile.template_id !== expected.templateId ||
    !isDeepStrictEqual(current.qa.inputs, expected.inputs) ||
    (expected.profile !== undefined && !isDeepStrictEqual(current.qa.profile, expected.profile))
  )
    throw new ReviewQaConfigurationError(
      'QA selection changed while queued; review the current profile and inputs, then requeue',
    );
}

export function assertExpectedExecutionTemplate(
  current: ExecutionTemplateReference | undefined,
  expected: ExecutionTemplateReference | undefined,
): void {
  if (!expected) return;
  if (
    !current ||
    current.id !== expected.id ||
    current.sourceId !== expected.sourceId ||
    current.sha256 !== expected.sha256 ||
    current.skillsSourceOverride?.digest !== expected.skillsSourceOverride?.digest
  ) {
    const actual = current
      ? `${current.id} from ${current.sourceId} at ${current.sha256}`
      : 'no configured execution template';
    throw new Error(
      `Execution template changed while queued: expected ${expected.id} from ${expected.sourceId} at ${expected.sha256}, got ${actual}. Queue the dispatch again.`,
    );
  }
}
