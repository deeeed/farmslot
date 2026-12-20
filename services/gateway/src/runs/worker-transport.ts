// The one transport decision shared by run creation and queue admission, so they cannot drift.
import type {
  EvalBlindTrial,
  QueueItem,
  SessionTransport,
  WorkerTransport,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { usesEvalTrialCapsule } from '../evals/trial-policy.js';
import {
  normalizeRunner,
  runnerHasNativeTransport,
  runnerRequiresNativeTransport,
} from '../runners/registry.js';

/** The operator's `config.sessionTransport`, read by an async caller before the decision. */
export interface WorkerTransportDefault {
  transport: SessionTransport;
  /** The runner an unnamed request falls back to, from its candidate slots or its project. */
  projectRunner?: string;
}

export interface WorkerTransportRequest {
  /** The caller's transport. Authoritative; callers validate it strictly. */
  requested: WorkerTransport | undefined;
  /** The parent run's transport, which applies only where this request's runner supports it. */
  inherited?: WorkerTransport;
  runner: string | undefined;
  /** A run with a parent keeps the parent's transport, including an older parent's implicit tmux. */
  hasParent: boolean;
  transportDefault: WorkerTransportDefault | undefined;
  queueKind?: QueueItem['queueKind'];
  blind?: EvalBlindTrial;
  /** A nudge types into the worker already in the slot, so the default cannot choose for it. */
  nudgeReuse?: boolean;
  /** The strict ownership check a native worker must pass; it throws when the caller does not. */
  requireOwner: () => string;
}

/** Whether the caller passes the strict ownership check. Only its refusal means no. */
export function ownsNativeWorker(requireOwner: () => string): boolean {
  try {
    requireOwner();
    return true;
  } catch (error) {
    // The refusal is the answer here: an omitted transport falls back to tmux instead of failing.
    if (error instanceof GatewayMethodError && error.code === 'AUTH_FORBIDDEN') return false;
    throw error;
  }
}

/** A named runner that cannot run natively; dispatch gives an unnamed one the slot's recorded runner. */
export function isTerminalOnlyRunner(runner: string | null | undefined): boolean {
  return Boolean(runner) && !runnerHasNativeTransport(normalizeRunner(runner ?? undefined));
}

function defaultsToNative(request: WorkerTransportRequest): boolean {
  const { transportDefault } = request;
  if (transportDefault?.transport !== 'native') return false;
  if (request.nudgeReuse || usesEvalTrialCapsule(request.blind)) return false;
  const runner = request.runner ?? transportDefault.projectRunner;
  return (
    Boolean(runner) &&
    runnerHasNativeTransport(normalizeRunner(runner)) &&
    ownsNativeWorker(request.requireOwner)
  );
}

/** A child that names its own runner cannot take a transport that runner lacks. */
function inheritedTransport({ inherited, runner }: WorkerTransportRequest) {
  if (inherited === 'native' && isTerminalOnlyRunner(runner)) return 'tmux';
  if (inherited === 'tmux' && runnerRequiresNativeTransport(runner)) return 'native';
  return inherited;
}

/**
 * Requested transport, then the parent's, then a native-only runner, then the operator default where
 * it can apply. Undefined means the operator default does not decide this request; it then runs in tmux.
 */
export function resolveWorkerTransport(
  request: WorkerTransportRequest,
): WorkerTransport | undefined {
  const settled = request.requested ?? inheritedTransport(request);
  if (settled) return settled;
  if (runnerRequiresNativeTransport(request.runner)) return 'native';
  if (!request.transportDefault || request.hasParent) return undefined;
  if (request.queueKind && request.queueKind !== 'dispatch') return undefined;
  return defaultsToNative(request) ? 'native' : 'tmux';
}
