import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_TRANSFER,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import {
  isNativeHostNotReadyError,
  isNativeHostUnavailableError,
  isNativeHostVersionSkewError,
} from '@farmslot/agent-runtime/native/host-unavailable';
import {
  Methods,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeWorkerAccountSwitch,
  type NativeWorkerSessionBinding,
} from '@farmslot/protocol';

import { isNodeTransportUnavailableError } from '../../fleet/node-rpc.js';
import { isRetryableTransientStepError } from '../../run-engine/transient-step-retry.js';
import { getRun, updateRun } from '../../runs/store.js';
import { PromptDeliveryUncertainError } from '../registry.js';

import { classifyRunnerAuthRequiredError } from './auth-preflight.js';
import { assertHostLossResumable } from './host-loss-resume.js';
import {
  formatNativeHostSkewWaitDetail,
  type NativeHostSkewWaitProgress,
  resolveNativeHostSkewWaitBudgetMs,
  retryOnNativeHostVersionSkew,
  waitForNativeHostReady,
} from './host-wait.js';
import { routeNativeExecution } from './node.js';
import { assertAccountSwitchStillAllowed } from './worker-account-switch.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Record a clear progress detail on the run's currently active step while waiting for host refresh. */
export function recordRunSkewWaitDetail(
  runId: string,
  progress: NativeHostSkewWaitProgress,
  emit?: (event: string, payload: unknown) => void,
): void {
  const detail = formatNativeHostSkewWaitDetail(progress);
  const current = getRun(runId);
  const active = current?.steps.find((step) => step.status === 'running');
  if (current && active && active.detail !== detail) {
    updateRun(runId, {
      steps: current.steps.map((step) => (step.name === active.name ? { ...step, detail } : step)),
    });
  }
  emit?.('dispatch.step', { name: 'native-host-refresh', detail, outcome: 'waiting' });
}

async function runFreshLaunchPreflight(input: {
  binding: NativeWorkerSessionBinding;
  beforeFreshLaunch: () => Promise<void>;
  admission: () => Promise<void>;
  checkedSession: (
    info: NativeSessionInfo,
    binding: NativeWorkerSessionBinding,
  ) => NativeSessionInfo;
  setReadingHostState: (reading: boolean) => void;
  setHostLacksReservation: (lacks: boolean) => void;
}): Promise<void> {
  input.setReadingHostState(true);
  // An earlier pass may have sent ENSURE since the last list: only this list can prove absence.
  input.setHostLacksReservation(false);
  const listed = (await routeNativeExecution(
    input.binding.ownerPrincipalId,
    Methods.NATIVE_SESSION_LIST,
    { executionNodeId: input.binding.executionNodeId },
  )) as NativeSessionListResult;
  input.setReadingHostState(false);
  const retainedSession = listed.sessions.find((session) => session.id === input.binding.sessionId);
  input.setHostLacksReservation(!retainedSession && !listed.unavailableExecutionNodes?.length);
  await input.admission();
  if (listed.unavailableExecutionNodes?.length)
    throw new Error('Native worker presence is unavailable; reconcile before launch');
  if (retainedSession) input.checkedSession(retainedSession, input.binding);
  else await input.beforeFreshLaunch();
  await input.admission();
}

function throwClassifiedEnsureError(input: {
  error: unknown;
  ensureSent: boolean;
  skewWaited: boolean;
  signal?: AbortSignal;
  runner: string;
  binding: NativeWorkerSessionBinding;
}): never {
  const { error, ensureSent, skewWaited, signal, runner, binding } = input;
  // A deterministic pre-admission skew refusal (or an abort/cancellation while waiting
  // before anything was sent) proves no worker was launched.
  if (
    !ensureSent &&
    (isNativeHostVersionSkewError(error) || skewWaited || signal?.aborted || isAbortError(error))
  ) {
    throw error;
  }
  const authError = classifyRunnerAuthRequiredError({
    error,
    runner,
    node: binding.executionNodeId,
    profileId: binding.profile?.profileId,
    accountLabel: binding.accountLabel,
  });
  if (authError) throw authError;
  throw new NativeWorkerOperationUncertainError(
    'launch',
    `Native worker launch is unconfirmed: ${(error as Error).message}`,
    error,
  );
}

function buildEnsureWorkerParams(input: {
  binding: NativeWorkerSessionBinding;
  runner: string;
  model: string;
  cwd: string;
  launch: NativeWorkerLaunch;
  evalCapsuleVersion?: number;
}): Record<string, unknown> {
  const { binding } = input;
  return {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    ...nativeProfileSessionParams(binding.profile),
    runner: input.runner,
    model: input.model,
    resultSchema: binding.resultSchema,
    cwd: input.cwd,
    launch: input.launch,
    ...(input.evalCapsuleVersion ? { evalCapsuleVersion: input.evalCapsuleVersion } : {}),
  };
}

export interface EnsureNativeWorkerHostWaitInput {
  runId: string;
  binding: NativeWorkerSessionBinding;
  runner: string;
  model: string;
  cwd: string;
  launch: NativeWorkerLaunch;
  /** For an eval trial's worker: the version its host must have (trialHostRequirement). */
  evalCapsuleVersion?: number;
  hostWaitBudgetMs?: number;
  hostSkewWaitBudgetMs?: number;
  signal?: AbortSignal;
  beforeFreshLaunch?: () => Promise<void>;
  admission: () => Promise<void>;
  checkCancel: () => void;
  checkedSession: (
    info: NativeSessionInfo,
    binding: NativeWorkerSessionBinding,
  ) => NativeSessionInfo;
  refuseUnsentLaunch: (
    error: unknown,
    state: { ensureSent: boolean; hostLacksReservation: boolean },
  ) => Promise<void>;
  clearUnsentReservation?: () => Promise<void>;
  emit?: (event: string, payload: unknown) => void;
}

/**
 * Send `NATIVE_WORKER_ENSURE` with bounded waits for both restarting hosts (`NATIVE_HOST_UNAVAILABLE`)
 * and draining skewed hosts (`NATIVE_HOST_VERSION_SKEW`).
 *
 * A deterministic pre-admission `NATIVE_HOST_VERSION_SKEW` refusal (or cancellation/abort while
 * waiting before anything is sent) is never wrapped in `NativeWorkerOperationUncertainError`.
 */
export async function ensureNativeWorkerWithHostWait(
  input: EnsureNativeWorkerHostWaitInput,
): Promise<NativeSessionInfo> {
  const { binding } = input;
  const totalSkewBudgetMs = resolveNativeHostSkewWaitBudgetMs(input.hostSkewWaitBudgetMs);
  let hostLacksReservation = false;
  let ensureSent = false;
  let hostWaited = false;
  let freshLaunchPrepared = false;
  let skewWaited = false;
  let skewSpentMs = 0;
  for (;;) {
    let readingHostState = false;
    try {
      if (
        input.beforeFreshLaunch &&
        !freshLaunchPrepared &&
        !binding.generation &&
        !binding.handoffFrom
      ) {
        await runFreshLaunchPreflight({
          binding,
          beforeFreshLaunch: input.beforeFreshLaunch,
          admission: input.admission,
          checkedSession: input.checkedSession,
          setReadingHostState: (reading) => {
            readingHostState = reading;
          },
          setHostLacksReservation: (lacks) => {
            hostLacksReservation = lacks;
          },
        });
        freshLaunchPrepared = true;
      }
      const created = (await retryOnNativeHostVersionSkew({
        executionNodeId: binding.executionNodeId,
        budgetMs: Math.max(0, totalSkewBudgetMs - skewSpentMs),
        signal: input.signal,
        assertCurrent: input.admission,
        checkCancel: input.checkCancel,
        onWait: (progress) => {
          skewWaited = true;
          skewSpentMs += progress.nextDelayMs;
          recordRunSkewWaitDetail(input.runId, progress, input.emit);
        },
        operation: async () => {
          ensureSent = true;
          try {
            return await routeNativeExecution(
              binding.ownerPrincipalId,
              NATIVE_WORKER_ENSURE,
              buildEnsureWorkerParams(input),
            );
          } catch (error) {
            if (isNativeHostVersionSkewError(error)) ensureSent = false;
            throw error;
          }
        },
      })) as { session: NativeSessionInfo };
      return input.checkedSession(created.session, binding);
    } catch (error) {
      const hostNotReady = readingHostState
        ? isNativeHostNotReadyError(error)
        : isNativeHostUnavailableError(error);
      if (!hostWaited && hostNotReady) {
        hostWaited = true;
        ensureSent = false;
        freshLaunchPrepared = false;
        try {
          await waitForNativeHostReady({
            owner: binding.ownerPrincipalId,
            executionNodeId: binding.executionNodeId,
            ...(input.hostWaitBudgetMs === undefined ? {} : { budgetMs: input.hostWaitBudgetMs }),
            assertCurrent: input.admission,
          });
          continue;
        } catch (waited) {
          await input.refuseUnsentLaunch(waited, { ensureSent, hostLacksReservation });
          throw new NativeWorkerOperationUncertainError(
            'launch',
            `Native worker launch is unconfirmed: ${(waited as Error).message}`,
            waited,
          );
        }
      }
      await input.refuseUnsentLaunch(error, { ensureSent, hostLacksReservation });
      if (!ensureSent && isNativeHostVersionSkewError(error)) {
        await input.clearUnsentReservation?.();
      }
      // The host just listed no such session and ENSURE was never sent, so no worker can exist:
      // the dispatch step retries a pending support bundle or a capacity refusal from a clean start.
      if (!ensureSent && hostLacksReservation && isRetryableTransientStepError(error)) {
        await input.clearUnsentReservation?.();
        throw error;
      }
      throwClassifiedEnsureError({
        error,
        ensureSent,
        skewWaited,
        signal: input.signal,
        runner: input.runner,
        binding,
      });
    }
  }
}

/** Send `NATIVE_WORKER_TRANSFER` with bounded drain-on-idle skew wait. */
export async function transferNativeWorkerWithSkewWait(input: {
  runId: string;
  owner: string;
  executionNodeId: string;
  params: Record<string, unknown>;
  budgetMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => Promise<void> | void;
  checkCancel?: () => void;
  route?: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  emit?: (event: string, payload: unknown) => void;
}): Promise<{ session: NativeSessionInfo }> {
  const route = input.route ?? routeNativeExecution;
  return (await retryOnNativeHostVersionSkew({
    executionNodeId: input.executionNodeId,
    budgetMs: input.budgetMs,
    signal: input.signal,
    assertCurrent: input.assertCurrent,
    checkCancel: input.checkCancel,
    onWait: (progress) => recordRunSkewWaitDetail(input.runId, progress, input.emit),
    operation: () => route(input.owner, NATIVE_WORKER_TRANSFER, input.params),
  })) as { session: NativeSessionInfo };
}

export type ResumeNativeWorkerOptions = (
  | {
      purpose: 'parking';
      relocation?: { fromCwd: string };
      contextId: string;
      commandId: string;
      text: string;
      assertCurrent: () => void;
    }
  | { purpose: 'blocked-worker'; commandId: string; assertCurrent: () => void }
  /** The worker of a monitored run, before the resume window its host stop opened ends. */
  | { purpose: 'host-loss'; assertCurrent?: () => void }
  | {
      /** Continue on another account after `failedCommandId` ran out of quota. */
      purpose: 'account-switch';
      commandId: string;
      failedCommandId: string;
      accountSwitch: NativeWorkerAccountSwitch;
      assertCurrent: () => void;
    }
  | {
      purpose: 'handoff';
      contextId: string;
      assertCurrent: () => void;
      /** The transfer already validated this exact launch against its recorded digest. */
      launch?: NativeWorkerLaunch;
    }
  | { purpose: 'review-fix'; assertCurrent?: () => void }
  | { purpose: 'ci-fix'; assertCurrent?: () => void }
  | {
      purpose: 'operator-message';
      contextId: string;
      commandId: string;
      text: string;
      assertCurrent: () => void;
    }
  | {
      purpose: 'review';
      contextId: string;
      text: string;
      commandId?: string;
      assertCurrent?: () => void;
    }
) & { hostSkewWaitBudgetMs?: number; signal?: AbortSignal };

/** True when a warm reviewer launch failure must not trigger a cold-review fallback. */
export function isNonFallbackWarmReviewError(error: unknown): boolean {
  return (
    error instanceof PromptDeliveryUncertainError ||
    isNativeHostVersionSkewError(error) ||
    (error instanceof NativeWorkerOperationUncertainError && error.operation === 'delivery')
  );
}

/** True when a deterministic host-skew refusal occurred before session creation or warm transfer. */
export function isUnadmittedNativeHostSkewFailure(
  error: unknown,
  session:
    | Pick<
        NativeWorkerSessionBinding,
        'acceptedAt' | 'generation' | 'handoffFrom' | 'handoffCompletedAt'
      >
    | undefined,
): boolean {
  if (!session || !isNativeHostVersionSkewError(error) || session.acceptedAt) return false;
  return session.handoffFrom ? !session.handoffCompletedAt : !session.generation;
}

/** Preserve deterministic skew refusals and existing uncertain errors when reconciling a dispatch. */
export function wrapRetainedNativeLaunchError(error: unknown): unknown {
  if (error instanceof NativeWorkerOperationUncertainError || isNativeHostVersionSkewError(error)) {
    return error;
  }
  return new NativeWorkerOperationUncertainError(
    'delivery',
    'Native worker reconciliation requires attention; existing work is preserved.',
    error,
  );
}

/** Send `NATIVE_WORKER_RESUME` or `NATIVE_WORKER_ENSURE` during recovery with bounded skew wait. */
export async function resumeNativeWorkerCallWithSkewWait(input: {
  runId: string;
  owner: string;
  executionNodeId: string;
  method: typeof NATIVE_WORKER_RESUME | typeof NATIVE_WORKER_ENSURE;
  params: Record<string, unknown>;
  budgetMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => Promise<void> | void;
  checkCancel?: () => void;
  route?: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
}): Promise<{ session: NativeSessionInfo }> {
  const route = input.route ?? routeNativeExecution;
  return (await retryOnNativeHostVersionSkew({
    executionNodeId: input.executionNodeId,
    budgetMs: input.budgetMs,
    signal: input.signal,
    assertCurrent: input.assertCurrent,
    checkCancel: input.checkCancel,
    onWait: (progress) => recordRunSkewWaitDetail(input.runId, progress),
    operation: () => route(input.owner, input.method, input.params),
  })) as { session: NativeSessionInfo };
}

/** Send `NATIVE_WORKER_RESUME` with bounded skew wait and completion-resume uncertainty mapping. */
export async function callRecoveryResume(input: {
  runId: string;
  binding: NativeWorkerSessionBinding;
  params: Record<string, unknown>;
  options: ResumeNativeWorkerOptions | undefined;
  completion: boolean;
  checkCancel: () => void;
  assertCurrent: () => Promise<void>;
}): Promise<{ session: NativeSessionInfo }> {
  await assertAccountSwitchStillAllowed(input.runId, input.binding);
  // Admission and host waits take time: the window must still be open when the process starts.
  const assertWindowOpen = () => {
    if (input.options?.purpose === 'host-loss') assertHostLossResumable(getRun(input.runId));
  };
  assertWindowOpen();
  try {
    return await resumeNativeWorkerCallWithSkewWait({
      runId: input.runId,
      owner: input.binding.ownerPrincipalId,
      executionNodeId: input.binding.executionNodeId,
      method: NATIVE_WORKER_RESUME,
      params: input.params,
      budgetMs: input.options?.hostSkewWaitBudgetMs,
      signal: input.options?.signal,
      checkCancel: input.checkCancel,
      assertCurrent: async () => {
        await input.assertCurrent();
        assertWindowOpen();
      },
    });
  } catch (error) {
    if (input.completion && isNodeTransportUnavailableError(error))
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Native reviewer completion resume is unconfirmed; reconcile its reserved command',
        error,
      );
    throw error;
  }
}

/** Send idempotent `NATIVE_WORKER_ENSURE` for a live legacy session with bounded skew wait. */
export function callRecoveryLegacyEnsure(input: {
  runId: string;
  binding: NativeWorkerSessionBinding;
  runner: string;
  model: string;
  cwd: string;
  launch: NativeWorkerLaunch;
  options: ResumeNativeWorkerOptions | undefined;
  checkCancel: () => void;
  assertCurrent: () => Promise<void>;
}): Promise<{ session: NativeSessionInfo }> {
  const { binding } = input;
  return resumeNativeWorkerCallWithSkewWait({
    runId: input.runId,
    owner: binding.ownerPrincipalId,
    executionNodeId: binding.executionNodeId,
    method: NATIVE_WORKER_ENSURE,
    params: {
      sessionId: binding.sessionId,
      executionNodeId: binding.executionNodeId,
      ...nativeProfileSessionParams(binding.profile),
      runner: input.runner,
      model: input.model,
      resultSchema: binding.resultSchema,
      cwd: input.cwd,
      launch: input.launch,
    },
    budgetMs: input.options?.hostSkewWaitBudgetMs,
    signal: input.options?.signal,
    checkCancel: input.checkCancel,
    assertCurrent: input.assertCurrent,
  });
}
