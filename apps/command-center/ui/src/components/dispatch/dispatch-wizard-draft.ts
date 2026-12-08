import type {
  DevInteractiveProfile,
  FlowType,
  PoolConfig,
  ProjectConfig,
  TaskTemplateSelection,
  WorkerTemplateOption,
} from '@farmslot/protocol';
import {
  interactiveWorkerTemplateOption,
  modeForFlow as sharedModeForFlow,
  resolvePRWorkflowDefaults,
  resolveQaProfileId,
  selectedTemplateMode as sharedSelectedTemplateMode,
  selectQaProfile,
  workspacePolicyMachines,
} from '@farmslot/protocol';

import type { EffortLevel } from '../../utils/runner-options.js';

export interface DispatchDraftState {
  flowType: FlowType | null;
  ticketId: string;
  project: string;
  model: string;
  runner: string;
  effort: EffortLevel;
  mode: 'interactive' | 'autonomous';
  devInteractiveProfile: DevInteractiveProfile;
  reviewTier: '' | 'light' | 'standard' | 'full';
  skipPrepare: boolean;
  reviewSequence: import('@farmslot/protocol').ReviewSequence;
}

export function selectedTaskTemplate(
  options: ReadonlyArray<WorkerTemplateOption>,
  selectedFileName: string,
): TaskTemplateSelection | undefined {
  const selected = options.find((option) => option.fileName === selectedFileName);
  if (!selected || selected.isDefault) return undefined;
  return { fileName: selected.fileName, variant: selected.variant ?? null };
}

export function interactiveTemplateOption(
  options: ReadonlyArray<WorkerTemplateOption>,
): WorkerTemplateOption | undefined {
  return interactiveWorkerTemplateOption(options);
}

export function modeForFlow(flowType: FlowType) {
  return flowType === 'review-pr' || flowType === 'qa' ? 'autonomous' : sharedModeForFlow(flowType);
}

export function selectedTemplateMode(...args: Parameters<typeof sharedSelectedTemplateMode>) {
  return args[0] === 'review-pr' || args[0] === 'qa'
    ? 'autonomous'
    : sharedSelectedTemplateMode(...args);
}

export function projectApps(
  configs: ReadonlyArray<{ name: string; apps?: string[] }>,
  projectName: string,
): string[] {
  return configs.find((project) => project.name === projectName)?.apps ?? [];
}

export interface PrepareProfileOption {
  name: string;
  label: string;
  description?: string;
  isDefault: boolean;
}

export function projectPrepareProfiles(
  configs: ReadonlyArray<{
    name: string;
    prepare?: import('@farmslot/protocol').ProjectPrepareConfig;
  }>,
  projectName: string,
): PrepareProfileOption[] {
  const prepare = configs.find((project) => project.name === projectName)?.prepare;
  if (!prepare) return [];
  const profiles = prepare.profiles ?? {};
  // Mirrors gateway resolvePrepareProfile: core wins for implicit selection;
  // legacy projects retain prepare.default / "full" fallback behavior.
  const defaultName = prepare.core
    ? 'core'
    : (prepare.default ?? ('full' in profiles ? 'full' : ''));
  const entries = [
    ...(prepare.core ? ([['core', prepare.core]] as const) : []),
    ...Object.entries(profiles),
  ];
  return entries.map(([name, profile]) => ({
    name,
    label: profile.label || name,
    ...(profile.description ? { description: profile.description } : {}),
    isDefault: name === defaultName,
  }));
}

/** Keeps an operator's pick only while the project still declares it; nothing is preselected. */
export function syncSelectedAppForProject(apps: ReadonlyArray<string>, currentApp: string): string {
  if (apps.length <= 1) return '';
  return apps.includes(currentApp) ? currentApp : '';
}

/** The pinned slot's own app, from its pool entry. */
export function pinnedSlotApp(
  pools: ReadonlyArray<Pick<PoolConfig, 'slots'>>,
  slotId: string,
): string | undefined {
  if (!slotId) return undefined;
  return pools.flatMap((pool) => pool.slots).find((slot) => slot.id === slotId)?.app;
}

/**
 * The app a dispatch names: the operator's pick, else the pinned slot's own app. With
 * neither, none is sent and the slot's binding decides, so a correctly bound slot never
 * gets an app it is not prepared for.
 */
export function selectedDispatchApp(
  apps: ReadonlyArray<string>,
  pickedApp: string,
  pinnedSlotApp?: string,
): string | undefined {
  if (apps.length <= 1) return undefined;
  if (pickedApp) return pickedApp;
  return pinnedSlotApp && apps.includes(pinnedSlotApp) ? pinnedSlotApp : undefined;
}

export function appLabel(app: string): string {
  const parts = app.split('/').filter(Boolean);
  return parts.length > 0 ? (parts[parts.length - 1] ?? app) : app;
}

export function publicationReviewsEnabled(
  flowType: FlowType | null,
  mode?: 'interactive' | 'autonomous',
): boolean {
  if (flowType === 'fix-bug') return true;
  return flowType === 'dev' && mode === 'autonomous';
}

/** Keep the visible profile aligned with the gateway's existing workflow policy owner. */
export function qaDispatchReview(
  config: import('@farmslot/protocol').ProjectQaConfig | undefined,
  profileId: string,
  workflowDefaults?: import('@farmslot/protocol').ProjectWorkflowDefaults,
) {
  const { review } = resolvePRWorkflowDefaults({
    workflow: 'qa',
    farm: workflowDefaults,
  });
  return {
    ...review,
    qaProfileId: resolveQaProfileId(config, profileId || undefined, review.qaProfileId),
  };
}

/** Inputs stay skill-owned; only the selected farm profile and JSON shape are interpreted here. */
export function qaDispatchFields(
  config: import('@farmslot/protocol').ProjectQaConfig | undefined,
  profileId: string,
  rawInputs: string,
  workflowDefaults?: import('@farmslot/protocol').ProjectWorkflowDefaults,
) {
  const review = qaDispatchReview(config, profileId, workflowDefaults);
  const inputs = { ...review.qaInputs, ...parseQaInputOverrides(rawInputs) };
  const selected = selectQaProfile(config, review.qaProfileId, inputs);
  return { qaProfileId: selected.profile.id, qaInputs: selected.inputs };
}

export function parseQaInputOverrides(
  rawInputs: string,
): Record<string, import('@farmslot/protocol').QaInput> {
  let inputs: unknown = {};
  if (rawInputs.trim()) {
    try {
      inputs = JSON.parse(rawInputs);
    } catch (error) {
      throw new Error(`QA inputs must be a JSON object: ${(error as Error).message}`);
    }
  }
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs))
    throw new Error('QA inputs must be a JSON object');
  return inputs as Record<string, import('@farmslot/protocol').QaInput>;
}

export function availableReviewMachines(input: {
  pools: ReadonlyArray<PoolConfig>;
  project: string;
  machineFilters: ReadonlyArray<string>;
}): string[] {
  return [
    ...new Set(
      input.pools
        .filter(
          (pool) =>
            pool.reviewWorkspaces &&
            (pool.project === input.project ||
              pool.slots.some((slot) => slot.project === input.project)) &&
            (!input.machineFilters.length || input.machineFilters.includes(pool.machine)),
        )
        .map((pool) => pool.machine),
    ),
  ];
}

export function resolveReviewWorkspaceMachine(input: {
  reviewMachine: string;
  project: string;
  projectConfigs: ReadonlyArray<ProjectConfig>;
  machineFilters: ReadonlyArray<string>;
  reviewMachines: ReadonlyArray<string>;
}): string {
  if (input.reviewMachine.trim()) return input.reviewMachine.trim();
  if (input.machineFilters.length === 1) return input.machineFilters[0];
  const configured = input.projectConfigs.find((project) => project.name === input.project)
    ?.workflowDefaults?.['review-pr']?.execution;
  const policy =
    configured && 'workspacePolicy' in configured ? configured.workspacePolicy : undefined;
  if (
    policy?.kind === 'exact' &&
    (!input.machineFilters.length || input.machineFilters.includes(policy.machine))
  ) {
    return policy.machine;
  }
  if (policy && !input.machineFilters.length) return '';
  return (
    (policy?.kind === 'pool'
      ? input.reviewMachines.find((machine) =>
          (workspacePolicyMachines(policy) ?? input.reviewMachines).includes(machine),
        )
      : undefined) ??
    input.reviewMachines[0] ??
    ''
  );
}

export function resolveWorkflowSelectionError(input: {
  flowType: FlowType | null;
  configurationError: string;
  machineFilters: ReadonlyArray<string>;
  workspaceMachine: string;
  validateQa: () => void;
}): string | null {
  if (input.flowType === 'qa') {
    try {
      input.validateQa();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (input.configurationError) return input.configurationError;
  if (input.flowType !== 'review-pr') return null;
  if (input.machineFilters.length > 1 && !input.workspaceMachine)
    return 'Choose a review machine from the active machine filter.';
  if (
    input.machineFilters.length &&
    input.workspaceMachine &&
    !input.machineFilters.includes(input.workspaceMachine)
  )
    return 'Review machine is outside the active machine filter.';
  return null;
}

/** Resolved QA preset shown beside static review rounds; runtime QA is a separate flow. */
export function effectiveQaPresetTitle(
  projectConfigs: ReadonlyArray<ProjectConfig>,
  projectName: string,
  qaProfileId: string,
): string | null | undefined {
  const project = projectConfigs.find((entry) => entry.name === projectName);
  if (!project) return undefined;
  const config = project.qa;
  if (!config?.profiles.length) return null;
  const selection = qaDispatchReview(config, qaProfileId, project.workflowDefaults);
  const preset = config.profiles.find((profile) => profile.id === selection.qaProfileId);
  return preset?.title ?? 'Choose a QA profile';
}
