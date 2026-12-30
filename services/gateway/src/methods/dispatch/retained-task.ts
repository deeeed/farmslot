import {
  isNativeHostNotReadyError,
  isNativeHostVersionSkewError,
} from '@farmslot/agent-runtime/native/host-unavailable';
import {
  Methods,
  type NativeSessionListResult,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { type SlotVars } from '../../core/config.js';
import { slotFileExists } from '../../core/slot-io.js';
import { taskReceiptAdmitted } from '../../host-services/task-receipt-check.js';
import { routeNativeExecution } from '../../runners/native/node.js';
import { verifyHostedTaskOnSlot } from '../../tasks/hosted-task-init.js';

/**
 * Admits a retained task before dispatch acts on it. A native launch hashes the whole pin right
 * before the worker starts, so here it checks only the receipt and returns the verification still
 * owed; the launch must run it unless its own probe did. Every other launch, and a receipt this
 * check does not accept, gets the full verification now, with its refusals.
 */
export async function admitRetainedTask(
  vars: SlotVars,
  taskDir: string,
  verifiedAtLaunch: boolean,
  step: (name: string, detail: string) => void,
): Promise<(() => Promise<void>) | undefined> {
  if (verifiedAtLaunch && (await taskReceiptAdmitted(vars, taskDir))) {
    step('copy', 'Retained task receipt checked; its pin is verified before the worker starts');
    return () => verifyHostedTaskOnSlot(vars, taskDir);
  }
  await verifyHostedTaskOnSlot(vars, taskDir);
  step('copy', 'Retained task verified; task documents and evidence preserved');
  return undefined;
}

/**
 * Admits the task of a worker that is already reserved. A gateway that stopped between reserving
 * the worker and launching it forgot what `admitRetainedTask` returned, so the retry checks the
 * receipt and owes the verification again. A worker that accepted its task is only reconciled while
 * its host still holds the session; a host that lost it would launch another, which owes it too.
 */
export async function admitReservedTask(
  vars: SlotVars,
  taskDir: string,
  run: Run,
  step: (name: string, detail: string) => void,
): Promise<(() => Promise<void>) | undefined> {
  // The one task a dispatch admits with no receipt: a session older than receipts.
  if (
    run.metrics.runnerSessionId &&
    !(await slotFileExists(vars, `${taskDir}/artifacts/harness-provenance.json`))
  )
    return undefined;
  const binding = selectAgentContext(run, {
    role: primaryRoleForFlow(run.flowType),
  })?.nativeSession;
  if (!binding?.acceptedAt) return admitRetainedTask(vars, taskDir, true, step);
  return async () => {
    if (!(await hostHoldsSession(binding))) await verifyHostedTaskOnSlot(vars, taskDir);
  };
}

async function hostHoldsSession(binding: NativeWorkerSessionBinding): Promise<boolean> {
  try {
    const listed = (await routeNativeExecution(
      binding.ownerPrincipalId,
      Methods.NATIVE_SESSION_LIST,
      { executionNodeId: binding.executionNodeId },
    )) as NativeSessionListResult;
    return listed.sessions.some((session) => session.id === binding.sessionId);
  } catch (error) {
    // The launch waits for a restarting host itself. Until one answers nothing proves the session
    // is there, and the caller then verifies the task.
    if (isNativeHostNotReadyError(error) || isNativeHostVersionSkewError(error)) return false;
    throw error;
  }
}
