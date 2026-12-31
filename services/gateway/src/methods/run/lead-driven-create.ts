// ADR-088: turns a create request into a lead-driven run, on request or by project default.
import {
  interactiveRunConflict,
  interactiveRunDefaults,
  isLeadDrivenRun,
  type ProjectConfig,
  type RunCreateParams,
  type RunLeadSession,
  type RunOrigin,
} from '@farmslot/protocol';

/**
 * A project default covers only a plain dev create from a lead session. Anything the caller chose
 * that a lead-driven run cannot honour keeps the run it would have been without the default.
 */
export function leadDefaultApplies(
  params: RunCreateParams,
  projectConfig: Pick<ProjectConfig, 'defaultLeadRunMode'> | null,
  origin: RunOrigin | undefined,
): boolean {
  return (
    params.interactive === undefined &&
    projectConfig?.defaultLeadRunMode === 'interactive' &&
    origin !== undefined &&
    params.flowType === 'dev' &&
    params.mode === undefined &&
    params.taskFile === undefined &&
    params.executionTemplateId === undefined &&
    params.parentRunId === undefined &&
    params.backlogItemId === undefined &&
    params.engineState?.evalExperiment === undefined &&
    params.runner !== 'scripted' &&
    interactiveRunConflict(params) === null
  );
}

/** Applies the lead-driven defaults and state. Every other request is returned unchanged. */
export function withLeadDrivenRequest(
  params: RunCreateParams,
  projectConfig: Pick<ProjectConfig, 'defaultLeadRunMode'> | null,
  origin: RunOrigin | undefined,
): RunCreateParams {
  const byDefault = leadDefaultApplies(params, projectConfig, origin);
  if (!params.interactive && !byDefault) {
    if (isLeadDrivenRun(params))
      throw new Error('Lead-driven run state is gateway-owned; pass `interactive` instead');
    if (params.parentSession)
      throw new Error('parentSession applies only to an interactive lead-driven run');
    return params;
  }
  const leadSession: RunLeadSession | undefined =
    params.parentSession ??
    (byDefault && origin
      ? { executionNodeId: origin.executionNodeId, sessionId: origin.sessionId }
      : undefined);
  const { interactiveDev, ...engineState } = params.engineState ?? {};
  return {
    ...params,
    ...interactiveRunDefaults(params),
    interactive: true,
    ...(leadSession ? { parentSession: leadSession } : {}),
    engineState: {
      ...engineState,
      interactiveDev: {
        ...(interactiveDev?.initialContext
          ? { initialContext: interactiveDev.initialContext }
          : {}),
        leadDriven: true,
        ...(leadSession ? { leadSession } : {}),
        waitingOn: 'worker',
        waitingSince: new Date().toISOString(),
        leadWaitMs: 0,
        turnCount: 0,
        steerCount: 0,
      },
    },
  };
}
