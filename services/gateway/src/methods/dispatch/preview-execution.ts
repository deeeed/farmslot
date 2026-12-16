import {
  DEFAULT_CLAUDE_MODEL,
  type DispatchPreviewParams,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  normalizeRunner,
  runnerDefaultModel,
  runnerRequiresAccountResolvedModel,
} from '../../runners/registry.js';

/** A project's `defaults[flowType]` from project.json. */
export interface ProjectFlowDefault {
  runner: string;
  model: string;
}

/**
 * Keep explicit launch choices visible on both affinity and scored previews. Without an explicit
 * runner, a slot that names none takes the project's `defaults[flowType]` before the built-in
 * runner, so a project configured for another runner never falls back to it silently.
 */
export function resolvePreviewExecution(
  slotInfo: Pick<SlotStatus, 'runner' | 'model'>,
  params: Pick<DispatchPreviewParams, 'runner' | 'model'>,
  flowDefault?: ProjectFlowDefault,
): { runner: string; model: string } {
  if (!params.runner && !slotInfo.runner && flowDefault?.runner) {
    const runner = normalizeRunner(flowDefault.runner);
    return {
      runner,
      model: params.model ?? (flowDefault.model || resolvePreviewModel({ runner, model: null })),
    };
  }
  const runner = params.runner ? normalizeRunner(params.runner) : resolvePreviewRunner(slotInfo);
  const model =
    params.model ?? resolvePreviewModel(params.runner ? { runner, model: null } : slotInfo);
  return { runner, model };
}

/** Re-resolve a selected slot's preview runner and model with the project default. */
export function applyProjectFlowDefault(
  preview: { runner: string; model: string },
  slotInfo: Pick<SlotStatus, 'runner' | 'model'> | undefined,
  params: Pick<DispatchPreviewParams, 'runner' | 'model' | 'flowType'>,
  project: { defaults?: Record<string, ProjectFlowDefault> } | null | undefined,
): void {
  if (!slotInfo) return;
  Object.assign(
    preview,
    resolvePreviewExecution(slotInfo, params, project?.defaults?.[params.flowType]),
  );
}

export function resolvePreviewRunner(slotInfo: Pick<SlotStatus, 'runner'>): string {
  return normalizeRunner(slotInfo.runner || 'claude');
}

export function resolvePreviewModel(slotInfo: Pick<SlotStatus, 'runner' | 'model'>): string {
  const slotModel = slotInfo.model && slotInfo.model !== 'unknown' ? slotInfo.model : null;
  const runner = resolvePreviewRunner(slotInfo);
  if (slotModel) return slotModel;
  const defaultModel = runnerDefaultModel(runner);
  if (defaultModel) return defaultModel;
  return runnerRequiresAccountResolvedModel(runner) ? 'unknown' : DEFAULT_CLAUDE_MODEL;
}
