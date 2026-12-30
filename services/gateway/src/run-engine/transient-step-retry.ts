import {
  Events,
  NodeLinkFailure,
  PipelineSteps as S,
  primaryRoleForFlow,
  type Run,
  type RunStep,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { NodeSupportPendingError } from '../node-support/delivery-wait.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import { runSupersededSince } from './run-generation.js';

/** Bounded backoff schedule for transient pre-admission capacity / bundle-delivery errors inside a step. */
export const TRANSIENT_STEP_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
/** Waits before a launch reads its account again; a dispatch step also retries around them. */
const PENDING_NODE_SUPPORT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];
const INTERRUPTIBLE_SLEEP_SLICE_MS = 100;

const RETRYABLE_PRE_BRANCH_STEPS: ReadonlySet<string> = new Set([
  S.FIND_SLOT,
  S.GRADE,
  S.WRITE_TASK,
]);

/** `RESOURCE_BUSY`: another owner's command on the slot has yet to close out. */
const RETRYABLE_REFUSALS: ReadonlySet<string> = new Set([
  'CAPACITY',
  'BACKPRESSURE',
  'RESOURCE_BUSY',
]);

/** The error and its causes, outermost first. */
export function errorChain(error: unknown): unknown[] {
  const seen = new Set<unknown>();
  const chain: unknown[] = [];
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 6 && current !== undefined && current !== null && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

/**
 * True only for typed transient pre-admission node-capacity or busy-slot (`admitted === false`)
 * or pending support-bundle delivery (`NodeSupportPendingError`) errors that never
 * admit duplicate worker side effects.
 */
export function isRetryableTransientStepError(error: unknown): boolean {
  const chain = errorChain(error);
  if (chain.some((item) => item instanceof NativeWorkerOperationUncertainError)) return false;
  for (const item of chain) {
    if (
      item instanceof NodeLinkFailure &&
      RETRYABLE_REFUSALS.has(item.code) &&
      item.details?.admitted === false
    ) {
      return true;
    }
    if (item instanceof NodeSupportPendingError) return true;
  }
  return false;
}

/**
 * Pre-worker steps (and PREPARE strictly before branch setup has started, and
 * DISPATCH strictly before any worker launch intent or target exists) can safely
 * retry typed transient capacity / support-bundle delivery errors inside the step.
 *
 * Once `prepareBranch.started` is true, PREPARE must not retry the whole step
 * because re-entering `executePrepareStep` would flip `shouldForceNewPrepareBranch`
 * from `true` to `false`; per-command pre-admission capacity bursts inside branch
 * setup are already absorbed by `authorizeNodeLinkGrantWithBackoff`.
 */
export function canRetryTransientStepFailure(
  run: Run | undefined,
  stepName: string,
  error: unknown,
): boolean {
  if (!run || !isRetryableTransientStepError(error)) return false;
  if (RETRYABLE_PRE_BRANCH_STEPS.has(stepName)) return true;
  if (stepName === S.PREPARE) return run.engineState?.prepareBranch?.started !== true;
  if (stepName !== S.DISPATCH) return false;
  const primary = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  return (
    !primary?.target &&
    !primary?.promptDeliveryStartedAt &&
    !primary?.nativeSession?.launchRequestedAt
  );
}

/**
 * Repeat a read whose command never ran because the node support bundle was still being
 * delivered. For launches inside steps that cannot be retried whole, such as REVIEW.
 */
export async function retryPendingNodeSupport<T>(
  read: () => Promise<T>,
  delaysMs: readonly number[] = PENDING_NODE_SUPPORT_RETRY_DELAYS_MS,
): Promise<T> {
  for (const delayMs of delaysMs) {
    try {
      return await read();
    } catch (error) {
      if (!errorChain(error).some((item) => item instanceof NodeSupportPendingError)) throw error;
      console.warn(`[node-support] ${(error as Error).message}; retrying in ${delayMs}ms`);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return read();
}

export interface TransientStepRetryHooks<T> {
  execute: () => Promise<T>;
  getRun: () => Run | undefined;
  stepName: string;
  isStopped: () => boolean;
  onRetry: (attempt: number, maxRetries: number, delayMs: number, error: Error) => void;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

async function interruptibleSleep(ms: number, isStopped: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (!isStopped()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(remaining, INTERRUPTIBLE_SLEEP_SLICE_MS)),
    );
  }
}

export async function executeStepWithTransientRetry<T>(
  hooks: TransientStepRetryHooks<T>,
): Promise<T> {
  const delays = hooks.delaysMs ?? TRANSIENT_STEP_RETRY_DELAYS_MS;
  const sleep = hooks.sleep ?? ((ms: number) => interruptibleSleep(ms, hooks.isStopped));
  let attempt = 0;
  for (;;) {
    try {
      return await hooks.execute();
    } catch (error) {
      if (
        hooks.isStopped() ||
        attempt >= delays.length ||
        !canRetryTransientStepFailure(hooks.getRun(), hooks.stepName, error)
      ) {
        throw error;
      }
      const delayMs = delays[attempt]!;
      attempt += 1;
      hooks.onRetry(
        attempt,
        delays.length,
        delayMs,
        error instanceof Error ? error : new Error(String(error)),
      );
      await sleep(delayMs);
      if (hooks.isStopped()) throw error;
    }
  }
}

export interface ManagedTransientStepRetryParams<T> {
  runId: string;
  stepName: string;
  generation: number;
  execute: () => Promise<T>;
  getRun: (runId: string) => Run | undefined;
  isShuttingDown: () => boolean;
  updateRunStep: (runId: string, stepName: string, patch: Partial<RunStep>) => void;
  broadcast: (event: string, payload: Record<string, unknown>) => void;
}

export function runManagedStepWithTransientRetry<T>(
  params: ManagedTransientStepRetryParams<T>,
): Promise<T> {
  return executeStepWithTransientRetry({
    execute: params.execute,
    getRun: () => params.getRun(params.runId),
    stepName: params.stepName,
    isStopped: () =>
      params.isShuttingDown() || runSupersededSince(params.getRun(params.runId), params.generation),
    onRetry: (attempt, maxRetries, delayMs, error) => {
      const waitLabel = `${Math.max(1, Math.round(delayMs / 1_000))}s`;
      const detail = `Transient infrastructure error (${attempt}/${maxRetries}); retrying in ${waitLabel}: ${error.message}`;
      console.warn(
        `[run-engine] run ${params.runId.slice(0, 8)} step ${params.stepName} ${detail}`,
      );
      params.updateRunStep(params.runId, params.stepName, { detail });
      const latest = params.getRun(params.runId);
      if (latest) params.broadcast(Events.RUN_UPDATED, { run: latest });
    },
  });
}
