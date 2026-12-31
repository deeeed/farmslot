// Config-derived planner shared by run creation and queued source revalidation.
import path from 'node:path';

import {
  PR_BOUND_FLOW_TYPES,
  runCompletionRequestError,
  type RunCreateParams,
} from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import { loadProjectConfig } from '../../fleet/state.js';
import { resolvePriorQaRun } from '../../qa/lineage.js';
import { normalizeRunClassification } from '../../runs/store.js';
import { projectRunnerForFlow } from '../../runs/worker-transport-default.js';
import { SourceAdmissionRefusal } from '../../sources/runtime.js';
import { normalizeTicketRef, resolvePrBoundTicketRef } from '../dispatch/ticket-ref.js';
import { normalizeRunCreateMode } from '../run-create-mode.js';

import {
  finalizeCreateAdmissionChecks,
  resolveExecutionTemplateForCreate,
  resolveSkillsOverrideForCreate,
  resolveWorkerTaskTemplateForCreate,
  resolveWorkflowAndPublicationForCreate,
  resolveWorkspaceAdmissionForCreate,
} from './create-plan-templates.js';
import {
  assertCreateRequestGuards,
  interactiveDevProfileFor,
  resolveRunnerModelAndFollowUp,
  validateCreateTicketRef,
  validateReuseAndDuplicateGuards,
  validateTaskFileReadable,
} from './create-plan-validation.js';
import {
  resolveCreateSafetyTier,
  type RunCreateInternalOptions,
  type RunCreationPlan,
} from './create-types.js';
import { withLeadDrivenRequest } from './lead-driven-create.js';

async function assertProjectSourcesDispatchPrompt(params: RunCreateParams): Promise<void> {
  if (!currentProjectSources() || params.runner === 'none') return;
  const { resolveWorkerDispatchPrompt } = await import('../../runners/worker-prompt.js');
  try {
    await resolveWorkerDispatchPrompt(params.project, { taskFile: params.taskFile ?? 'TASK.md' });
  } catch (error) {
    throw new SourceAdmissionRefusal((error as Error).message, { cause: error });
  }
}

/** One config-derived planner serves creation and queued source revalidation. */
export async function planRunCreation(
  params: RunCreateParams,
  options: RunCreateInternalOptions = {},
): Promise<RunCreationPlan> {
  if (params.taskFile !== undefined && !path.isAbsolute(params.taskFile)) {
    throw new Error(
      'taskFile must be an absolute path resolved by the caller. Upgrade the Farmslot CLI on every node, then upgrade the gateway; older CLIs send relative task paths. Retry with the upgraded CLI or supply an absolute taskFile through RPC.',
    );
  }
  params = assertCreateRequestGuards(params);
  if (params.taskFile !== undefined) await validateTaskFileReadable(params.taskFile);
  params.ticketOrPr = normalizeTicketRef(params.ticketOrPr);

  const projectConfig = await loadProjectConfig(params.project);
  params = withLeadDrivenRequest(params, projectConfig, options.origin);
  await assertProjectSourcesDispatchPrompt(params);
  if (PR_BOUND_FLOW_TYPES.has(params.flowType))
    params.ticketOrPr = await resolvePrBoundTicketRef(
      params.ticketOrPr,
      params.flowType,
      async () => projectConfig?.ci?.repo,
    );

  const workflow = await resolveWorkflowAndPublicationForCreate(params, options, projectConfig);
  params = workflow.params;
  const initialContext = params.ticketOrPr;
  const initialWorkspaceAdmission = await resolveWorkspaceAdmissionForCreate(
    params,
    options,
    workflow.workflowDefaults,
    workflow.reviewOwner,
  );
  const devInteractiveProfile = interactiveDevProfileFor(params);
  if (devInteractiveProfile) params.devInteractiveProfile = devInteractiveProfile;
  // Safety-tier resolution (ADR-023 §3): explicit dispatch param > project
  // policy > runner intrinsic fallback. Applied before createRun so the run
  // persists the resolved tier and chained runs inherit it.
  params.safetyTier = resolveCreateSafetyTier(params.safetyTier, projectConfig?.defaultSafetyTier);

  await normalizeRunCreateMode(params, projectConfig);
  // After the mode is resolved: a project's template can make an omitted mode interactive.
  const completionError = runCompletionRequestError(params);
  if (completionError) throw new Error(completionError);
  if (!projectConfig?.executionTemplates && params.executionTemplateId) {
    throw new Error(
      'executionTemplateId is only valid for a project with execution_templates configured.',
    );
  }
  if (projectConfig?.executionTemplates && params.taskTemplate) {
    throw new Error(
      'Configured execution-template projects require executionTemplateId, not taskTemplate.',
    );
  }
  const { skillsSourceOverride, loadedSlotVars } = await resolveSkillsOverrideForCreate(
    params,
    options,
  );
  const executionTemplateSnapshot = await resolveExecutionTemplateForCreate(
    params,
    options,
    projectConfig,
    initialWorkspaceAdmission,
    skillsSourceOverride,
    loadedSlotVars,
  );

  const { lane, variant } = normalizeRunClassification(params);
  params.lane = lane;
  params.variant = variant ?? undefined;
  const normalizedTaskTemplate = await resolveWorkerTaskTemplateForCreate(params, projectConfig);
  validateCreateTicketRef(params, initialContext, projectConfig);
  params = await resolveRunnerModelAndFollowUp(params, projectConfig);
  const priorQa = await (options.priorQaResolver ?? resolvePriorQaRun)(params);
  if (priorQa) params = { ...params, qaMode: 'warm', priorQaRunId: priorQa.runId };
  const startRefSkipPrepareVerified = await validateReuseAndDuplicateGuards(params, options);

  const createParams = {
    ...(normalizedTaskTemplate ? { ...params, taskTemplate: normalizedTaskTemplate } : params),
    ...(startRefSkipPrepareVerified ? { startRefSkipPrepareVerified: true as const } : {}),
  };
  const { workspaceAdmission, qaAfterReview } = await finalizeCreateAdmissionChecks(
    params,
    options,
    projectConfig,
    initialWorkspaceAdmission,
    workflow.reviewOwner,
    workflow.publicationOwner,
    workflow.directPublication,
  );
  return {
    params: createParams,
    projectRunner: projectRunnerForFlow(projectConfig, createParams.flowType),
    priorQa,
    workflowExecution: options.workflowExecution ?? workflow.workflowDefaults.execution,
    reviewQa: workflow.reviewQa,
    qaAfterReview,
    directReviewPublication: workflow.directPublication,
    executionTemplateSnapshot,
    skillsSourceOverride,
    workspaceAdmission,
    staticReviewOwner: workflow.staticReviewOwner,
  };
}
