// Workflow defaults, workspace admission, skills override, and template resolution for planRunCreation.
import { isDeepStrictEqual } from 'node:util';

import {
  captureQaAfterReview,
  resolvePRWorkflowDefaults,
  type Run,
  type RunCreateParams,
} from '@farmslot/protocol';

import { loadProjectVars, loadSlotVars } from '../../core/config.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { loadProjectConfig } from '../../fleet/state.js';
import {
  assertSkillsOverrideDisjointFromSlotRepo,
  assertSkillsOverrideSlotHostCompatible,
  localSkillsOverrideAllowedSlots,
  normalizeSkillsSourceOverrideInput,
  resolveSkillsSourceOverrideForPlacement,
  type RunSkillsSourceOverride,
  verifyResolvedSkillsSourceOverride,
} from '../../host-services/skills-source-override.js';
import { inspectOffSlotPRRepairTarget } from '../../pr-monitoring/repair-admission.js';
import { captureDirectReviewPublication } from '../../review-publication/direct.js';
import {
  assertReviewWorkspacePlacement,
  inspectReviewWorkspaceTarget,
  isOffSlotPRRepairPlacement,
  resolveWorkspaceReviewTemplate,
  type ReviewWorkspaceAdmission,
} from '../../review-workspaces/admission.js';
import { resolveDirectWorkflowDefaults } from '../../review-workspaces/direct-defaults.js';
import { configuresReviewSkill } from '../../review-workspaces/skills.js';
import {
  resolveStaticReviewOwner,
  type StaticReviewOwner,
} from '../../security/native-worker-owner.js';
import { currentSessionOriginator } from '../../security/work-originator.js';
import { resolveConfiguredExecutionTemplateForRunSlot } from '../../tasks/execution-template-catalog.js';
import { resolveWorkerTemplateSelectionForRun } from '../../tasks/worker-template-options.js';

import { assertExpectedExecutionTemplate, type RunCreateInternalOptions } from './create-types.js';

type ProjectConfig = Awaited<ReturnType<typeof loadProjectConfig>>;
type DirectWorkflowDefaults = Awaited<ReturnType<typeof resolveDirectWorkflowDefaults>>;

export async function resolveWorkflowAndPublicationForCreate(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
  projectConfig: ProjectConfig,
): Promise<{
  params: RunCreateParams;
  workflowDefaults: DirectWorkflowDefaults;
  staticReviewOwner: StaticReviewOwner | undefined;
  publicationOwner: string | undefined;
  directPublication: ReturnType<typeof captureDirectReviewPublication> | undefined;
  reviewQa: DirectWorkflowDefaults['reviewQa'];
  reviewOwner: () => StaticReviewOwner;
}> {
  const reviewOwner = () =>
    resolveStaticReviewOwner(options.prWork ? undefined : options.reviewDelegation);
  const staticReviewOwner =
    params.flowType === 'review-pr' && params.reviewValidationDepth !== 'full-live'
      ? reviewOwner()
      : undefined;
  const workflowDefaults = await resolveDirectWorkflowDefaults(params, projectConfig, {
    purpose: options.sourcePlanningPurpose ?? 'run',
    execution: options.workflowExecution,
    excludingRunId: options.replanningRunId,
    prWork: options.prWork,
    ...(staticReviewOwner ? { ownerId: staticReviewOwner.ownerId } : {}),
  });
  params = workflowDefaults.params;
  if (
    (params.publishReview === true || params.reviewTeamId) &&
    (params.flowType !== 'review-pr' || params.reviewValidationDepth === 'full-live')
  )
    throw new Error('Publication flags require static review-pr');
  const publicationOwner = options.prWork ? undefined : staticReviewOwner?.ownerId;
  const directPublication = publicationOwner
    ? captureDirectReviewPublication(params, projectConfig, publicationOwner)
    : undefined;
  const reviewQa = workflowDefaults.reviewQa;
  if (reviewQa && options.reviewQaContract)
    reviewQa.contract = structuredClone(options.reviewQaContract);
  assertReviewWorkspacePlacement({ ...params, prWork: options.prWork });
  return {
    params,
    workflowDefaults,
    staticReviewOwner,
    publicationOwner,
    directPublication,
    reviewQa,
    reviewOwner,
  };
}

export async function resolveWorkspaceAdmissionForCreate(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
  workflowDefaults: DirectWorkflowDefaults,
  reviewOwner: () => StaticReviewOwner,
): Promise<ReviewWorkspaceAdmission | undefined> {
  if (!params.reviewWorkspaceTarget) return undefined;
  if (!params.runner || !params.model)
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      'Workspace execution requires an explicit runner and model',
    );
  if (isOffSlotPRRepairPlacement({ ...params, prWork: options.prWork })) {
    const originator = currentSessionOriginator();
    if (originator.kind !== 'principal') {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Off-slot PR repair requires an authenticated principal',
      );
    }
    await inspectOffSlotPRRepairTarget(
      {
        project: params.project,
        machine: params.reviewWorkspaceTarget.machine,
        runner: params.runner,
        model: params.model,
        effort: params.effort,
      },
      originator.principalId,
      options.replanningRunId,
    );
    return undefined;
  }
  const workspaceAdmission =
    workflowDefaults.admission ??
    (await inspectReviewWorkspaceTarget(
      {
        project: params.project,
        machine: params.reviewWorkspaceTarget.machine,
        runner: params.runner,
        model: params.model,
        effort: params.effort,
        transport: params.transport,
        nativeProfile: params.nativeProfile,
        domain: params.domain,
      },
      reviewOwner().ownerId,
      options.replanningRunId,
    ));
  params.executionTemplateId =
    params.executionTemplateId ?? workspaceAdmission.project.staticReview!.templateId;
  if (params.executionTemplateId !== workspaceAdmission.project.staticReview!.templateId)
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      'Select the configured static-review template',
    );
  params.completionPolicy = 'artifact-only';
  return workspaceAdmission;
}

export async function resolveSkillsOverrideForCreate(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
): Promise<{
  skillsSourceOverride: RunSkillsSourceOverride | undefined;
  loadedSlotVars: Awaited<ReturnType<typeof loadSlotVars>> | undefined;
}> {
  const skillsOverrideInput = normalizeSkillsSourceOverrideInput(params);
  if (params.taskFile !== undefined && skillsOverrideInput) {
    throw new Error(
      'skillsSourceOverride cannot be combined with a pre-authored taskFile: authored and retained tasks skip write-task and cannot stamp per-run Skills override provenance into both handoff records.',
    );
  }
  let skillsSourceOverride: RunSkillsSourceOverride | undefined;
  let loadedSlotVars: Awaited<ReturnType<typeof loadSlotVars>> | undefined;
  if (options.expectedSkillsSourceOverride) {
    if (!skillsOverrideInput) {
      throw new Error(
        'Skills source override disappeared during source revalidation; refusing replan fail-closed.',
      );
    }
    skillsSourceOverride = await verifyResolvedSkillsSourceOverride(
      options.expectedSkillsSourceOverride,
    );
    if (params.slotId) loadedSlotVars = await loadSlotVars(params.slotId);
  } else if (skillsOverrideInput) {
    if (params.slotId) loadedSlotVars = await loadSlotVars(params.slotId);
    skillsSourceOverride = await resolveSkillsSourceOverrideForPlacement(skillsOverrideInput, {
      project: params.project,
      allowedSlots: params.allowedSlots,
      slotVars: loadedSlotVars,
    });
  }
  if (skillsSourceOverride) {
    if (loadedSlotVars) {
      assertSkillsOverrideSlotHostCompatible(loadedSlotVars, skillsSourceOverride);
      await assertSkillsOverrideDisjointFromSlotRepo(
        loadedSlotVars.remoteRepo,
        skillsSourceOverride,
      );
    } else if (!params.slotId && options.expectedSkillsSourceOverride) {
      const { hasProjectSlots, localSlotIds } = await localSkillsOverrideAllowedSlots(
        params.project,
        params.allowedSlots,
      );
      if (hasProjectSlots && localSlotIds.length === 0) {
        throw new Error(
          `Local skillsSourceOverride (${skillsSourceOverride.resolvedPath}) requires a slot on the gateway host, but project "${params.project}" has no eligible local slots.`,
        );
      }
    }
  }
  return { skillsSourceOverride, loadedSlotVars };
}

export async function resolveExecutionTemplateForCreate(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
  projectConfig: ProjectConfig,
  workspaceAdmission: ReviewWorkspaceAdmission | undefined,
  skillsSourceOverride: RunSkillsSourceOverride | undefined,
  loadedSlotVars: Awaited<ReturnType<typeof loadSlotVars>> | undefined,
): Promise<Run['executionTemplate']> {
  let executionTemplateSnapshot: Run['executionTemplate'];
  if (
    workspaceAdmission &&
    !configuresReviewSkill(workspaceAdmission.project.staticReview?.support, params.domain)
  ) {
    executionTemplateSnapshot = await resolveWorkspaceReviewTemplate({
      project: params.project,
      pool: workspaceAdmission.pool,
      mode: params.mode ?? 'autonomous',
      domain: params.domain,
      executionTemplateId: params.executionTemplateId,
    });
  }
  if (projectConfig?.executionTemplates && params.slotId) {
    const [projectVars, slotVars] = await Promise.all([
      loadProjectVars(params.project),
      loadedSlotVars ? Promise.resolve(loadedSlotVars) : loadSlotVars(params.slotId),
    ]);
    executionTemplateSnapshot = (
      await resolveConfiguredExecutionTemplateForRunSlot(projectVars, slotVars, {
        flowType: params.flowType,
        mode: params.mode,
        domain: params.domain,
        executionTemplateId: params.executionTemplateId,
        candidateTemplate: params.engineState?.evalExperiment?.candidateTemplate,
        skillsSourceOverride,
      })
    ).reference;
  }
  assertExpectedExecutionTemplate(executionTemplateSnapshot, options.expectedExecutionTemplate);
  return executionTemplateSnapshot;
}

export async function resolveWorkerTaskTemplateForCreate(
  params: RunCreateParams,
  projectConfig: ProjectConfig,
): Promise<RunCreateParams['taskTemplate']> {
  const shouldResolveImplicitInteractiveTemplate =
    params.mode === 'interactive' &&
    (params.flowType === 'dev' || params.flowType === 'pr-complete');
  if (
    projectConfig?.executionTemplates ||
    (!params.taskTemplate && !shouldResolveImplicitInteractiveTemplate)
  ) {
    return undefined;
  }
  const projectVars = await loadProjectVars(params.project);
  const selectedTemplate = await resolveWorkerTemplateSelectionForRun(
    projectVars,
    params.flowType,
    params.mode,
    params.taskTemplate,
    params.domain,
  ).catch((err) => {
    if (
      !params.taskTemplate &&
      params.flowType === 'pr-complete' &&
      params.mode === 'interactive' &&
      /Worker template not found/.test((err as Error).message)
    ) {
      return null;
    }
    throw err;
  });
  if (
    selectedTemplate &&
    (params.taskTemplate ||
      selectedTemplate.selectionSource === 'implicit-interactive-dev' ||
      selectedTemplate.selectionSource === 'implicit-interactive-pr-complete')
  ) {
    return {
      fileName: selectedTemplate.fileName,
      variant: selectedTemplate.variant,
    };
  }
  return undefined;
}

export async function finalizeCreateAdmissionChecks(
  params: RunCreateParams,
  options: RunCreateInternalOptions,
  projectConfig: ProjectConfig,
  workspaceAdmission: ReviewWorkspaceAdmission | undefined,
  reviewOwner: () => StaticReviewOwner,
  publicationOwner: string | undefined,
  directPublication: ReturnType<typeof captureDirectReviewPublication> | undefined,
): Promise<{
  workspaceAdmission: ReviewWorkspaceAdmission | undefined;
  qaAfterReview: ReturnType<typeof captureQaAfterReview> | undefined;
}> {
  // Last ownership check at the durable create boundary (after all awaits above).
  if (options.beforeCreateAsync) await options.beforeCreateAsync();
  if (workspaceAdmission && params.reviewWorkspaceTarget) {
    workspaceAdmission = await inspectReviewWorkspaceTarget(
      {
        project: params.project,
        machine: params.reviewWorkspaceTarget.machine,
        runner: params.runner!,
        model: params.model!,
        effort: params.effort,
        transport: params.transport,
        nativeProfile: params.nativeProfile,
        domain: params.domain,
      },
      reviewOwner().ownerId,
      options.replanningRunId,
    );
  } else if (
    isOffSlotPRRepairPlacement({ ...params, prWork: options.prWork }) &&
    params.reviewWorkspaceTarget
  ) {
    const originator = currentSessionOriginator();
    if (originator.kind !== 'principal') {
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Off-slot PR repair requires an authenticated principal',
      );
    }
    await inspectOffSlotPRRepairTarget(
      {
        project: params.project,
        machine: params.reviewWorkspaceTarget.machine,
        runner: params.runner!,
        model: params.model!,
        effort: params.effort,
      },
      originator.principalId,
      options.replanningRunId,
    );
  }
  if (publicationOwner) {
    const currentPublication = captureDirectReviewPublication(
      params,
      await loadProjectConfig(params.project),
      publicationOwner,
    );
    if (!isDeepStrictEqual(currentPublication, directPublication))
      throw new Error('Publication policy changed during admission; create the run again');
  }
  const qaAfterReview =
    params.flowType === 'review-pr' && projectConfig?.qa?.after_review?.enabled
      ? captureQaAfterReview(
          projectConfig.qa,
          resolvePRWorkflowDefaults({ workflow: 'qa', farm: projectConfig.workflowDefaults }),
        )
      : undefined;
  return { workspaceAdmission, qaAfterReview };
}
