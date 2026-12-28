// Whether a native worker stopped because its account has no quota left.
import {
  type AgentRole,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { resolveNativeContext } from '../../agents/native-context.js';
import { loadSlotVars } from '../../core/config.js';
import { AMBIENT_ACCOUNT_LABEL } from '../../runners/provider-accounts.js';
import { RunnerQuotaExhaustedError } from '../../runners/runner-execution-error.js';
import { exhaustedSeatResetsAt } from '../../runners/runner-seats.js';
import { getRun } from '../../runs/store.js';

/** The last failed command of each run whose quota was read: one read per failure, not per poll. */
const checkedFailures = new Map<
  string,
  { commandId: string; observedAt: number; resetsAt: string | null }
>();

/**
 * The shared first half of quota detection: the last command failed and nothing is pending. The
 * second half is the account reporting a spent window with a future reset. Neither reads text.
 */
export function stoppedOnFailedCommand(stop: {
  outcome?: string;
  pending: boolean;
  state: NativeSessionReadResult['session']['state'];
}): boolean {
  return (
    stop.outcome === 'failed' && !stop.pending && ['idle', 'closed', 'failed'].includes(stop.state)
  );
}

/** The seat a worker's account is known by in quota readings and the exhaustion ledger. */
export function workerSeatLabel(binding: NativeWorkerSessionBinding): string {
  return binding.profile?.profileId ?? binding.accountLabel ?? AMBIENT_ACCOUNT_LABEL;
}

function nativeWorker(runId: string, role?: AgentRole, contextId?: string) {
  const run = getRun(runId);
  const context = run && selectAgentContext(run, { role, contextId });
  const binding = run && resolveNativeContext(run, context)?.binding;
  return run && binding ? { run, context, binding } : undefined;
}

/** A switch cut short leaves its intent on the binding; the monitor finishes it first. */
export function assertNoPendingAccountSwitch(
  runId: string,
  role?: AgentRole,
  contextId?: string,
): void {
  const recovery = nativeWorker(runId, role, contextId)?.binding.recovery;
  if (!recovery?.accountSwitch) return;
  throw new RunnerQuotaExhaustedError(
    `The worker's move to account "${recovery.accountSwitch.profile.profileId}" has not finished.`,
    recovery.requestedAt ? Date.parse(recovery.requestedAt) : 0,
    recovery.commandId,
    true,
  );
}

/**
 * Throws when the worker's last turn failed and its account itself reports a spent window that
 * has not reset. Both facts are structured; the failure's text is never read for either.
 */
export async function assertNativeWorkerQuota(
  runId: string,
  slotId: string,
  snapshot: NativeSessionReadResult,
  role?: AgentRole,
  contextId?: string,
  readReset: typeof exhaustedSeatResetsAt = exhaustedSeatResetsAt,
): Promise<void> {
  const { session } = snapshot;
  const last = snapshot.commands.at(-1);
  if (
    !last ||
    !stoppedOnFailedCommand({
      outcome: last.outcome,
      pending: snapshot.pendingRequests.length > 0,
      state: session.state,
    })
  ) {
    checkedFailures.delete(runId);
    return;
  }
  const worker = nativeWorker(runId, role, contextId);
  const runner = worker?.context?.runner;
  if (!worker || !runner) return;
  const label = workerSeatLabel(worker.binding);
  let checked = checkedFailures.get(runId);
  if (checked?.commandId !== last.commandId) {
    checked = {
      commandId: last.commandId,
      observedAt: Date.now(),
      resetsAt: await readReset(await loadSlotVars(slotId), runner, label),
    };
    checkedFailures.set(runId, checked);
  }
  if (!checked.resetsAt) return;
  throw new RunnerQuotaExhaustedError(
    `Account "${label}" has no ${runner} quota left until ${checked.resetsAt}.`,
    checked.observedAt,
    last.commandId,
    false,
  );
}
