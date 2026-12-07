import {
  Events,
  NodeLinkFailure,
  PipelineSteps as S,
  primaryRoleForFlow,
  type Run,
  type RunStep,
} from '@farmslot/protocol';

import { selectAgentContext } from '../agents/contexts.js';
import { NodeSupportPendingError } from '../node-support/remote-command.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';

import { runSupersededSince } from './run-generation.js';

/** Bounded backoff schedule for transient pre-admission capacity / bundle-delivery errors inside a step. */
export const TRANSIENT_STEP_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

const RETRYABLE_PRE_WORKER_STEPS: ReadonlySet<string> = new Set([
  S.FIND_SLOT,
  S.GRADE,
  S.WRITE_TASK,
  S.PREPARE,
]);

const TRANSIENT_INFRA_MESSAGE_RE =
  /Node resource grant capacity reached|still being delivered after \d+ms/i;

function errorChain(error: unknown): unknown[] {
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
 * True only for clearly transient, pre-admission node-capacity or support-bundle
 * delivery errors that never admit duplicate worker side effects.
 */
export function isRetryableTransientStepError(error: unknown): boolean {
  const chain = errorChain(error);
  if (chain.some((item) => item instanceof NativeWorkerOperationUncertainError)) return false;
  for (const item of chain) {
    if (
      item instanceof NodeLinkFailure &&
      (item.code === 'CAPACITY' || item.code === 'BACKPRESSURE') &&
      item.details?.admitted === false
    ) {
      return true;
    }
    if (item instanceof NodeSupportPendingError) return true;
  }
  return error instanceof Error && TRANSIENT_INFRA_MESSAGE_RE.test(error.message);
}

/**
 * Steps before worker launch (and DISPATCH strictly before any worker launch
 * intent or target exists) can safely retry transient node capacity and
 * support-bundle delivery errors inside the step instead of blocking the run.
 */
export function canRetryTransientStepFailure(
  run: Run | undefined,
  stepName: string,
  error: unknown,
): boolean {
  if (!run || !isRetryableTransientStepError(error)) return false;
  if (RETRYABLE_PRE_WORKER_STEPS.has(stepName)) return true;
  if (stepName !== S.DISPATCH) return false;
  const primary = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  return (
    !primary?.target &&
    !primary?.promptDeliveryStartedAt &&
    !primary?.nativeSession?.launchRequestedAt
  );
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

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function executeStepWithTransientRetry<T>(
  hooks: TransientStepRetryHooks<T>,
): Promise<T> {
  const delays = hooks.delaysMs ?? TRANSIENT_STEP_RETRY_DELAYS_MS;
  const sleep = hooks.sleep ?? defaultSleep;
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
