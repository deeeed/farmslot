// Request, ticket, runner, follow-up, and reuse validation helpers for planRunCreation.
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_DEV_INTERACTIVE_PROFILE,
  type DevInteractiveProfile,
  EXECUTION_CHECKLIST_DOCUMENT,
  isEvalProofInput,
  parseGitHubRef,
  PR_BOUND_FLOW_TYPES,
  type RunCreateParams,
} from '@farmslot/protocol';
import {
  assertReviewPolicy,
  assertReviewSequence,
  assertWarmReviewContext,
  parseReviewRequestContext,
} from '@farmslot/review-dispatch';

import { isValidManualBacklogRunHandoff } from '../../backlog/store.js';
import { assertPinnedRunNativeCoverage } from '../../evals/native-coverage-guard.js';
import { buildFollowUpLineage, isFollowUpFlow } from '../../family-observability/context.js';
import { findFollowUpParentRun } from '../../family-observability/state.js';
import { loadFleetStatus, type loadProjectConfig } from '../../fleet/state.js';
import { assertStartRefSkipPrepareEligible } from '../../projects/start-ref-policy.js';
import { assertQaAdmission, PriorQaRefusal } from '../../qa/lineage.js';
import { assertPrimaryReviewContext } from '../../run-engine/review-plan.js';
import {
  assertSupportedRunnerSpelling,
  normalizeRunner,
  resolveRequestedHarnessProfile,
  runnerSupportsModel,
} from '../../runners/registry.js';
import { assertScriptedRunnerConfig } from '../../runners/scripted-config.js';
import { resolveStrictAccountDispatchModel } from '../../runners/visible-models.js';
import { getAllRuns, listRuns } from '../../runs/store.js';
import { resolveDispatchTargetBranch } from '../dispatch/target-branch.js';
import { assertTicketRefMatchesProjectRepo, validateTicketRef } from '../dispatch/ticket-ref.js';

import { applyComparisonBranchPolicy } from './comparison-branch-policy.js';
import { assertDuplicateRunAllowed, type RunCreateInternalOptions } from './create-types.js';
import {
  assertRunnerEffortCompatible,
  validateReviewSequenceCompatibility,
} from './runner-compat-validation.js';
import {
  buildLocalDevRef,
  isInternalArtifactOnlyEvalTicket,
  isManualBacklogRef,
  isValidTicketForFlow,
} from './ticket-policy.js';

type ProjectConfig = Awaited<ReturnType<typeof loadProjectConfig>>;

export function interactiveDevProfileFor(
  params: Pick<RunCreateParams, 'flowType' | 'mode' | 'devInteractiveProfile'>,
): DevInteractiveProfile | undefined {
  if (params.flowType !== 'dev' || params.mode !== 'interactive') return undefined;
  return params.devInteractiveProfile ?? DEFAULT_DEV_INTERACTIVE_PROFILE;
}

export function buildManualTicketData(
  initialContext: string,
  existing?: RunCreateParams['ticketData'],
): NonNullable<RunCreateParams['ticketData']> {
  return {
    title: existing?.title?.trim() || initialContext.trim(),
    description: existing?.description?.trim() || initialContext.trim(),
    acceptanceCriteria: existing?.acceptanceCriteria ?? [],
    affectedArea: existing?.affectedArea ?? '',
    stepsToReproduce: existing?.stepsToReproduce ?? [],
    screenshots: existing?.screenshots ?? [],
    labels: existing?.labels ?? [],
    comments: existing?.comments ?? [],
    linkedTickets: existing?.linkedTickets ?? [],
    source: existing?.source ?? 'manual',
  };
}

/**
 * An existing task file skips write-task, so create never renders CHECKLIST.md.
 * Refuse before the run is stored. Find-slot and prepare have not started.
 */
async function assertTaskChecklist(taskFile: string): Promise<void> {
  const checklist = path.join(path.dirname(taskFile), EXECUTION_CHECKLIST_DOCUMENT);
  try {
    await access(checklist, constants.R_OK);
    if ((await stat(checklist)).isFile()) return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
  }
  throw new Error(
    `Task dir has no CHECKLIST.md: ${checklist}. Use --ticket with --execution-template, or provide CHECKLIST.md.`,
  );
}

export async function validateTaskFileReadable(taskFile: string): Promise<void> {
  try {
    await access(taskFile, constants.R_OK);
    if (!(await stat(taskFile)).isFile()) throw new Error('Task path is not a file');
  } catch (error) {
    throw new Error(
      `taskFile is not a readable file on the gateway: ${taskFile}. Make the task available on the gateway filesystem before creating the run.`,
      { cause: error },
    );
  }
  await assertTaskChecklist(taskFile);
}

export function assertCreateRequestGuards(params: RunCreateParams): RunCreateParams {
  if (assertQaAdmission(params) === 'warm' && params.taskFile !== undefined)
    throw new PriorQaRefusal(
      'FAILED_PRECONDITION',
      'Warm QA requires generated QA task inputs and cannot be combined with --task-file.',
    );
  const proof = params.engineState?.evalExperiment?.blind?.proof;
  if (
    proof &&
    (!isEvalProofInput(proof) ||
      params.flowType !== 'qa' ||
      params.lane !== 'comparison' ||
      params.completionPolicy !== 'artifact-only')
  )
    throw new Error('Proof eval metadata requires a valid artifact-only comparison QA run.');
  // Gateway-internal — clients must not forge HEAD verification.
  delete params.startRefSkipPrepareVerified;
  if ('expectedQa' in params)
    throw new Error('QA admission expectations cannot be supplied in run parameters');
  if ('workflowExecution' in params)
    throw new Error('Workflow execution snapshots cannot be supplied in run parameters');
  if ('reviewPublication' in params || 'directReviewPublication' in params)
    throw new Error('Publication authority cannot be supplied in run parameters');
  if (params.engineState?.publishGate?.humanPublicationAdoption)
    throw new Error('Human publication adoption receipts are gateway-owned');
  if ('qaAfterReview' in params)
    throw new Error('Automatic QA snapshots cannot be supplied in run parameters');
  if (params.reviewSequence) assertReviewSequence(params.reviewSequence, { maxRows: 5 });
  assertPrimaryReviewContext(params);
  if (params.reviewPolicy) assertReviewPolicy(params.reviewPolicy);
  if (params.reviewSequenceContext) {
    const context = parseReviewRequestContext(
      params.reviewSequenceContext,
      params.reviewSequence?.length ?? 0,
    );
    if (context.freshChain)
      throw new Error('A fresh review chain applies only to a new review-pr request');
  }
  if (params.reviewSequence)
    assertWarmReviewContext(params.reviewSequence, params.reviewSequenceContext);
  if (!params.project) throw new Error('Missing required field: project');
  if (params.harnessProfile !== undefined) {
    assertSupportedRunnerSpelling(params.runner);
    const requestedHarness = resolveRequestedHarnessProfile(params.runner, params.harnessProfile);
    if (requestedHarness && !params.runner?.trim()) {
      return { ...params, runner: requestedHarness.runner };
    }
  }
  return params;
}

export function validateCreateTicketRef(
  params: RunCreateParams,
  initialContext: string,
  projectConfig: ProjectConfig,
): void {
  if (params.flowType === 'qa') {
    validateTicketRef(params.ticketOrPr, params.flowType);
    if (!parseGitHubRef(params.ticketOrPr))
      params.ticketData = buildManualTicketData(
        params.initialContext ?? params.ticketOrPr,
        params.ticketData,
      );
    else
      assertTicketRefMatchesProjectRepo(params.ticketOrPr, params.project, projectConfig?.ci?.repo);
    return;
  }
  if (isInternalArtifactOnlyEvalTicket(params)) return;
  if (
    params.flowType === 'dev' &&
    params.mode === 'interactive' &&
    !isManualBacklogRef(params.ticketOrPr) &&
    !isValidTicketForFlow(params.ticketOrPr, params.flowType)
  ) {
    params.initialContext = params.initialContext || initialContext;
    params.ticketData = buildManualTicketData(initialContext, params.ticketData);
    params.ticketOrPr = buildLocalDevRef(initialContext);
    params.familyRootTicketOrPr = params.familyRootTicketOrPr ?? params.ticketOrPr;
  } else if (
    params.ticketData?.source === 'manual' &&
    isManualBacklogRef(params.ticketOrPr) &&
    !PR_BOUND_FLOW_TYPES.has(params.flowType) &&
    isValidManualBacklogRunHandoff(
      (params as RunCreateParams & { backlogItemId?: string }).backlogItemId,
      params.ticketOrPr,
      params.project,
    )
  ) {
    params.familyRootTicketOrPr = params.familyRootTicketOrPr ?? params.ticketOrPr;
  } else {
    if (!PR_BOUND_FLOW_TYPES.has(params.flowType))
      validateTicketRef(params.ticketOrPr, params.flowType);
    assertTicketRefMatchesProjectRepo(params.ticketOrPr, params.project, projectConfig?.ci?.repo);
  }
}

export async function resolveRunnerModelAndFollowUp(
  params: RunCreateParams,
  projectConfig: ProjectConfig,
): Promise<RunCreateParams> {
  assertSupportedRunnerSpelling(params.runner);
  const normalizedRunner = params.runner ? normalizeRunner(params.runner) : undefined;
  assertScriptedRunnerConfig({
    runner: normalizedRunner,
    scripted: params.scripted,
    projectName: params.project,
    projectConfig,
  });
  // Runner+model compat. Codex on a ChatGPT account rejects Anthropic model
  // names with HTTP 400; the symmetric mismatch will bite Claude eventually
  // too. Throwing here means the caller (UI dispatch wizard, CLI, replay)
  // gets a clear synchronous error instead of a worker that fails on first
  // request. We deliberately do NOT auto-rewrite the model — silent rewrites
  // mask the bug class where the picker UI sends a bad combo.
  if (params.runner && params.model && !runnerSupportsModel(params.runner, params.model)) {
    throw new Error(
      `runner '${params.runner}' does not support model '${params.model}' — ` +
        `pick a compatible model in the dispatch UI or fix the call site.`,
    );
  }
  if (normalizedRunner) {
    const strictModel = resolveStrictAccountDispatchModel(normalizedRunner, params.model, {
      hasNativeProfile: Boolean(params.nativeProfile),
    });
    if (strictModel && (!params.model || params.model === 'unknown')) {
      params = { ...params, model: strictModel };
    }
    assertRunnerEffortCompatible({
      label: 'runner',
      runnerDisplay: params.runner ?? normalizedRunner,
      normalizedRunner,
      model: params.model,
      effort: params.effort,
      remediation:
        'omit effort or pick a compatible value in the dispatch UI or fix the call site.',
    });
  }
  validateReviewSequenceCompatibility(params.reviewSequence);
  // Auto-link follow-up flows to the prior fix-bug/dev/feature run on the same
  // PR/ticket so materializeInheritedContext can copy artifacts (notably
  // recipe.json — see family-context.ts FAMILY_ARTIFACT_SPECS). UI dispatches
  // never set parentRunId explicitly; without this lookup, every UI-dispatched
  // pr-complete starts an orphan family with HAS_RECIPE=no.
  // Only lineage fields are inherited — lane/variant stay as the caller set them.
  if (isFollowUpFlow(params.flowType) && !params.parentRunId) {
    const prMatch = params.ticketOrPr.match(/#(\d+)$/);
    const prNumber = prMatch ? parseInt(prMatch[1], 10) : null;
    const fleet = params.branch ? null : await loadFleetStatus();
    const resolvedFollowUpBranch =
      params.branch ??
      (await resolveDispatchTargetBranch(
        {
          project: params.project,
          flowType: params.flowType,
          ticketOrPr: params.ticketOrPr,
          targetBranch: params.branch,
        },
        { fleetSlots: fleet?.slots, logPrefix: 'run-create' },
      ));
    if (!params.branch && resolvedFollowUpBranch) params.branch = resolvedFollowUpBranch;
    const parent = findFollowUpParentRun(getAllRuns(), {
      ticketOrPr: params.ticketOrPr,
      prNumber,
      branch: resolvedFollowUpBranch,
      project: params.project,
    });
    if (parent) {
      Object.assign(params, buildFollowUpLineage(parent));
      console.log(
        `[run-create] auto-linked ${params.flowType} to parent ${parent.id.slice(0, 8)} (${parent.flowType}) on ${params.ticketOrPr}`,
      );
    }
  }
  return params;
}

export async function validateReuseAndDuplicateGuards(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
): Promise<boolean> {
  applyComparisonBranchPolicy(params);
  // A pinned run whose base has no native build would fail late in prepare. A preview or a
  // replan creates nothing new; eval.trial.start checked its own run.
  if (
    !options.nativeCoverageAdmitted &&
    !options.replanningRunId &&
    options.sourcePlanningPurpose !== 'preview'
  )
    await assertPinnedRunNativeCoverage(params);
  let startRefSkipPrepareVerified = false;
  if (params.startRef?.trim() && params.skipPrepare) {
    await assertStartRefSkipPrepareEligible(params);
    startRefSkipPrepareVerified = true;
  }
  // Guard: reject if there's already an active run for the same ticket
  const { runs: existing } = listRuns({ active: true });
  assertDuplicateRunAllowed(
    params,
    existing.filter((run) => run.id !== options.replanningRunId),
  );
  // Branch-affinity nudge guardrail: nudgeReuse only makes sense when the operator already
  // picked the busy slot in the dispatch wizard. Without slotId the engine has nothing to
  // bind and would silently fall through to fresh-slot scoring.
  if (params.nudgeReuse && !params.slotId) {
    throw new Error(
      'nudgeReuse requires slotId — pick the busy branch-matched slot in the wizard before requesting a nudge',
    );
  }
  if (params.nudgeReuse && !PR_BOUND_FLOW_TYPES.has(params.flowType)) {
    throw new Error(
      `nudgeReuse only supports PR-bound flows (${[...PR_BOUND_FLOW_TYPES].join(', ')}); got ${params.flowType}`,
    );
  }
  // Fresh replacement always requires an explicit slot pin. The selected row
  // may be a PR branch-affinity worker or an unowned warm runner on any flow.
  if (params.freshReuse && !params.slotId) {
    throw new Error(
      'freshReuse requires slotId — pick a replaceable warm or branch-matched slot before requesting fresh dispatch',
    );
  }
  if (params.nudgeReuse && params.freshReuse) {
    throw new Error('nudgeReuse and freshReuse are mutually exclusive — pick one mode');
  }
  return startRefSkipPrepareVerified;
}
