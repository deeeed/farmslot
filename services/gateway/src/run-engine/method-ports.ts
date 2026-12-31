/**
 * Dependency-inverted application ports invoked by `run-engine/`.
 *
 * `run-engine` depends only on these interfaces; the upper `methods/` layer
 * registers concrete implementations via `registerRunEngineMethodPorts` at
 * gateway bootstrap (`methods/wire-domain-ports.ts`).
 */
import type {
  DispatchExecuteParams,
  DispatchPreviewParams,
  DispatchPreviewResult,
  FlowType,
  HarnessProfile,
  NativeDispatchTimings,
  NativeWorkerSessionBinding,
  ProviderAccountsSnapshotParams,
  ProviderAccountsSnapshotResult,
  Run,
  RunCreateParams,
  RunCreateResult,
  RunReplayStepParams,
  RunReplayStepResult,
  RunResolveDecisionParams,
  RunResolveDecisionResult,
  SlotPrepareParams,
  SlotReleaseResult,
  SlotStatus,
  WorkerTransport,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/index.js';
import type { SlotSelectionOptions } from '../dispatch/slot-scoring.js';
import type {
  EventEmitter,
  SlotPrepareInternalOptions,
  SlotPrepareResult,
} from '../prepare/shared.js';
import type { SourceSlotPlans } from '../sources/slot-planning.js';
import type { EvalCandidateTemplate } from '../tasks/eval-candidate-template.js';

import type { SlotCapabilityCatalogs } from './slot-capability-requirements.js';

export interface RunEngineDispatchExecuteOptions {
  nativeRetainedFrom?: { runId: string; contextId: string };
  assertCurrent?: () => void;
  preparationRan?: boolean;
  preserveDispatchBaseline?: boolean;
  onLaunchAttempt?: () => void;
}

export interface RunEngineNudgeDispatchParams {
  slotId: string;
  taskFile: string;
  runId: string;
  ticketOrPr: string;
  flowType: 'pr-complete' | 'review-pr';
  targetBranch?: string | null;
}

export interface RunEngineNudgeDispatchResult {
  nudged: boolean;
  workerTarget: string;
  runner: string;
  model: string | null;
  harnessProfile: HarnessProfile;
}

export interface RunEngineWarmSessionHandoffParams {
  slotId: string;
  taskFile: string;
  runId: string;
  ticketOrPr: string;
  flowType: FlowType;
  parentRunId?: string | null;
  runner?: string | null;
  model?: string | null;
}

export type RunEngineWarmSessionHandoffResult =
  | {
      handedOff: true;
      workerTarget?: string;
      nativeSession?: NativeWorkerSessionBinding;
      runner: string;
      model: string | null;
    }
  | {
      handedOff: false;
      reason: string;
      disposition: 'fresh-dispatch' | 'hold';
    };

export interface RunEngineBranchAffinitySelectionOptions extends SlotSelectionOptions {
  activeRunIds?: ReadonlySet<string>;
  /** The requesting run's transport; a nudge is offered only to a worker on the same one. */
  transport?: WorkerTransport;
}

export interface RunEngineBranchAffinityNudgeCandidate {
  slot: SlotStatus;
  uncommittedCount: number;
  uncommittedFiles: string[];
  nudgeCount: number;
  ctxPct: number | null;
  prMatchKind: 'pr-number' | 'branch-slug';
  riskFlags: string[];
  canNudge: boolean;
}

export interface RunEngineDispatchPreviewInternalOptions {
  priorQa?: Run['priorQa'];
  overridePrincipalId?: string;
  includeProfileFit?: boolean;
  candidateTemplate?: EvalCandidateTemplate;
  skillsSourceOverride?: Run['skillsSourceOverride'];
  automaticLoadPinned?: boolean;
  sourcePlans?: SourceSlotPlans;
  sourcePlanningReady?: boolean;
  requiredCapabilities?: readonly string[];
  capabilityCatalogs?: SlotCapabilityCatalogs;
}

export interface RunEngineReapPrepareScopeOptions {
  identityPath?: string;
  expectedScope?: string;
  stillOwned?: () => Promise<boolean>;
}

export interface RunEngineMethodPorts {
  dispatchExecute(
    params: DispatchExecuteParams,
    emit: EventEmitter,
    options?: RunEngineDispatchExecuteOptions,
  ): Promise<{ dispatched: boolean; launchCommand?: string; timings?: NativeDispatchTimings }>;
  nudgeDispatch(
    params: RunEngineNudgeDispatchParams,
    emit: EventEmitter,
  ): Promise<RunEngineNudgeDispatchResult>;
  warmSessionHandoffDispatch(
    params: RunEngineWarmSessionHandoffParams,
    emit: EventEmitter,
  ): Promise<RunEngineWarmSessionHandoffResult>;
  dispatchPreview(
    params: DispatchPreviewParams,
    internalOptions?: RunEngineDispatchPreviewInternalOptions,
  ): Promise<DispatchPreviewResult>;
  prepareSlotForFreshReuse(slotId: string, newRunId: string): Promise<void>;
  refreshBranches(slots: SlotStatus[], options?: { force?: boolean; now?: number }): Promise<void>;
  collectBranchAffinityNudgeCandidates(
    slots: SlotStatus[],
    project: string,
    ticketOrPr: string,
    options?: RunEngineBranchAffinitySelectionOptions,
  ): Promise<RunEngineBranchAffinityNudgeCandidate[]>;
  verifyBranchAffinityNudgeStillEligible(
    slot: SlotStatus | undefined,
    project: string,
    ticketOrPr: string,
    options?: RunEngineBranchAffinitySelectionOptions,
  ): Promise<string | null>;
  teardownWorkerOnSlot(slotId: string, incomingRunId?: string): Promise<void>;
  slotPrepare(
    params: SlotPrepareParams,
    emit: EventEmitter,
    signal?: AbortSignal,
    opts?: SlotPrepareInternalOptions,
  ): Promise<SlotPrepareResult>;
  clearStalePrepareProcess(
    vars: SlotVars,
    pidFile: string,
    label: string,
    cleanupPatterns?: string[],
  ): Promise<boolean>;
  reapSlotPrepareScope(vars: SlotVars, opts?: RunEngineReapPrepareScopeOptions): Promise<boolean>;
  killSlotAgents(slotId: string, runId?: string): Promise<void>;
  runCreate(params: RunCreateParams, emit: EventEmitter): Promise<RunCreateResult>;
  runResolveDecision(
    params: RunResolveDecisionParams,
    emit: EventEmitter,
  ): Promise<RunResolveDecisionResult>;
  runReplayStep(params: RunReplayStepParams, emit: EventEmitter): Promise<RunReplayStepResult>;
  continuePRCompletionStep(
    runId: string,
    stepName: 'monitor' | 'review' | 'complete',
    emit: EventEmitter,
    acknowledge: () => Promise<boolean>,
  ): Promise<RunReplayStepResult & { continued: boolean }>;
  releaseCompletedRunSlot(run: Run): Promise<SlotReleaseResult>;
  providerAccountsSnapshot(
    params: ProviderAccountsSnapshotParams,
  ): Promise<ProviderAccountsSnapshotResult>;
}

export const RUN_ENGINE_METHOD_PORT_KEYS = [
  'dispatchExecute',
  'nudgeDispatch',
  'warmSessionHandoffDispatch',
  'dispatchPreview',
  'prepareSlotForFreshReuse',
  'refreshBranches',
  'collectBranchAffinityNudgeCandidates',
  'verifyBranchAffinityNudgeStillEligible',
  'teardownWorkerOnSlot',
  'slotPrepare',
  'clearStalePrepareProcess',
  'reapSlotPrepareScope',
  'killSlotAgents',
  'runCreate',
  'runResolveDecision',
  'runReplayStep',
  'continuePRCompletionStep',
  'releaseCompletedRunSlot',
  'providerAccountsSnapshot',
] as const;

type _AssertRunEnginePortKeysComplete = [
  Exclude<keyof RunEngineMethodPorts, (typeof RUN_ENGINE_METHOD_PORT_KEYS)[number]>,
  Exclude<(typeof RUN_ENGINE_METHOD_PORT_KEYS)[number], keyof RunEngineMethodPorts>,
] extends [never, never]
  ? true
  : never;
const _assertRunEnginePortKeysComplete: _AssertRunEnginePortKeysComplete = true;
void _assertRunEnginePortKeysComplete;

let registeredPorts: Partial<RunEngineMethodPorts> = {};

export function registerCompleteRunEngineMethodPorts(
  ports: RunEngineMethodPorts,
  options?: { onlyIfUnset?: boolean },
): void {
  registerRunEngineMethodPorts(ports, options);
}

export function registerRunEngineMethodPorts(
  ports: Partial<RunEngineMethodPorts>,
  options?: { onlyIfUnset?: boolean },
): void {
  if (!options?.onlyIfUnset) {
    registeredPorts = { ...registeredPorts, ...ports };
    return;
  }
  const next: Partial<RunEngineMethodPorts> = { ...registeredPorts };
  for (const key of Object.keys(ports) as Array<keyof RunEngineMethodPorts>) {
    if (!next[key] && ports[key]) {
      Object.assign(next, { [key]: ports[key] });
    }
  }
  registeredPorts = next;
}

export function getRunEngineMethodPort<K extends keyof RunEngineMethodPorts>(
  name: K,
): RunEngineMethodPorts[K] {
  const impl = registeredPorts[name];
  if (!impl) {
    throw new Error(
      `RunEngine method port '${name}' is not registered; ensure gateway domain ports are wired`,
    );
  }
  return impl;
}

export function resetRunEngineMethodPortsForTest(): void {
  registeredPorts = {};
}

export const dispatchExecute: RunEngineMethodPorts['dispatchExecute'] = (...args) =>
  getRunEngineMethodPort('dispatchExecute')(...args);
export const nudgeDispatch: RunEngineMethodPorts['nudgeDispatch'] = (...args) =>
  getRunEngineMethodPort('nudgeDispatch')(...args);
export const warmSessionHandoffDispatch: RunEngineMethodPorts['warmSessionHandoffDispatch'] = (
  ...args
) => getRunEngineMethodPort('warmSessionHandoffDispatch')(...args);
export const dispatchPreview: RunEngineMethodPorts['dispatchPreview'] = (...args) =>
  getRunEngineMethodPort('dispatchPreview')(...args);
export const prepareSlotForFreshReuse: RunEngineMethodPorts['prepareSlotForFreshReuse'] = (
  ...args
) => getRunEngineMethodPort('prepareSlotForFreshReuse')(...args);
export const refreshBranches: RunEngineMethodPorts['refreshBranches'] = (...args) =>
  getRunEngineMethodPort('refreshBranches')(...args);
export const collectBranchAffinityNudgeCandidates: RunEngineMethodPorts['collectBranchAffinityNudgeCandidates'] =
  (...args) => getRunEngineMethodPort('collectBranchAffinityNudgeCandidates')(...args);
export const verifyBranchAffinityNudgeStillEligible: RunEngineMethodPorts['verifyBranchAffinityNudgeStillEligible'] =
  (...args) => getRunEngineMethodPort('verifyBranchAffinityNudgeStillEligible')(...args);
export const teardownWorkerOnSlot: RunEngineMethodPorts['teardownWorkerOnSlot'] = (...args) =>
  getRunEngineMethodPort('teardownWorkerOnSlot')(...args);
export const slotPrepare: RunEngineMethodPorts['slotPrepare'] = (...args) =>
  getRunEngineMethodPort('slotPrepare')(...args);
export const clearStalePrepareProcess: RunEngineMethodPorts['clearStalePrepareProcess'] = (
  ...args
) => getRunEngineMethodPort('clearStalePrepareProcess')(...args);
export const reapSlotPrepareScope: RunEngineMethodPorts['reapSlotPrepareScope'] = (...args) =>
  getRunEngineMethodPort('reapSlotPrepareScope')(...args);
export const killSlotAgents: RunEngineMethodPorts['killSlotAgents'] = (...args) =>
  getRunEngineMethodPort('killSlotAgents')(...args);
export const runCreate: RunEngineMethodPorts['runCreate'] = (...args) =>
  getRunEngineMethodPort('runCreate')(...args);
export const runResolveDecision: RunEngineMethodPorts['runResolveDecision'] = (...args) =>
  getRunEngineMethodPort('runResolveDecision')(...args);
export const runReplayStep: RunEngineMethodPorts['runReplayStep'] = (...args) =>
  getRunEngineMethodPort('runReplayStep')(...args);
export const continuePRCompletionStep: RunEngineMethodPorts['continuePRCompletionStep'] = (
  ...args
) => getRunEngineMethodPort('continuePRCompletionStep')(...args);
export const releaseCompletedRunSlot: RunEngineMethodPorts['releaseCompletedRunSlot'] = (...args) =>
  getRunEngineMethodPort('releaseCompletedRunSlot')(...args);
export const providerAccountsSnapshot: RunEngineMethodPorts['providerAccountsSnapshot'] = (
  ...args
) => getRunEngineMethodPort('providerAccountsSnapshot')(...args);
