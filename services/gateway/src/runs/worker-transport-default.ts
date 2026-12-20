// Reads the operator default for requests that leave their worker transport open.
import { DEFAULT_RUNNER, type FlowType, type RunCreateParams } from '@farmslot/protocol';

import type { InternalDispatchQueueAddParams } from '../core/queue-types.js';
import { projectFlowDefault } from '../dispatch/slot-scoring/state.js';
import { isFollowUpFlow } from '../family-observability/context.js';
import { loadFleetStatus, loadProjectConfig } from '../fleet/state.js';
import { readSessionTransportSettings } from '../methods/session-transport-settings.js';

import { slotRecordsTerminalOnlyRunner, type WorkerTransportDefault } from './worker-transport.js';

type ProjectConfig = Awaited<ReturnType<typeof loadProjectConfig>>;

/** The runner dispatch gives a flow whose request names none; undefined for an unknown project. */
export function projectRunnerForFlow(
  project: ProjectConfig,
  flowType: FlowType,
): string | undefined {
  if (!project) return undefined;
  return projectFlowDefault(project.defaults, flowType)?.runner || DEFAULT_RUNNER;
}

export async function readWorkerTransportDefault(
  projectRunner: string | undefined,
): Promise<WorkerTransportDefault> {
  const { defaultTransport } = await readSessionTransportSettings();
  return { transport: defaultTransport, ...(projectRunner ? { projectRunner } : {}) };
}

/** The default for a run about to be created, whose slot may still be open. */
export async function runTransportDefault(
  params: Pick<RunCreateParams, 'runner' | 'project' | 'slotId' | 'allowedSlots'>,
  projectRunner: string | undefined,
): Promise<WorkerTransportDefault> {
  const transportDefault = await readWorkerTransportDefault(projectRunner);
  if (params.runner || transportDefault.transport !== 'native') return transportDefault;
  const named = params.slotId ? [params.slotId] : params.allowedSlots;
  const recorded = (await loadFleetStatus()).slots.find(
    (slot) =>
      (named?.length ? named.includes(slot.slot) : slot.project === params.project) &&
      slotRecordsTerminalOnlyRunner(slot.runner),
  )?.runner;
  return recorded ? { ...transportDefault, projectRunner: recorded } : transportDefault;
}

/**
 * The default to pin on a new queue row, or undefined when the row must stay open: PR automation
 * compares its own transport at admission, and run creation first links a follow-up flow to its
 * parent and applies the QA workflow policy.
 */
export async function queueTransportDefault(
  params: InternalDispatchQueueAddParams,
): Promise<WorkerTransportDefault | undefined> {
  if (params.transport !== undefined || params.parentRunId || params.prWork) return undefined;
  if (params.flowType === 'qa' || isFollowUpFlow(params.flowType)) return undefined;
  return readWorkerTransportDefault(
    params.runner
      ? undefined
      : projectRunnerForFlow(await loadProjectConfig(params.project), params.flowType),
  );
}
