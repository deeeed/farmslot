import type { NativeWorkerSessionBinding, Run } from '@farmslot/protocol';

import { type SlotVars } from '../../core/config.js';
import { slotFileExists } from '../../core/slot-io.js';
import { taskReceiptAdmitted } from '../../host-services/task-receipt-check.js';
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
 * The verification a worker reservation still owes. A gateway that stopped between reserving the
 * worker and launching it forgot what `admitRetainedTask` returned, so the retry owes it again. A
 * worker that accepted its task was verified before it started and is only reconciled. The one task
 * a dispatch admits with no receipt, a session older than receipts, is admitted here as well.
 */
export function verificationOwedByReservation(
  vars: SlotVars,
  taskDir: string,
  binding: Pick<NativeWorkerSessionBinding, 'acceptedAt'> | undefined,
  run: Pick<Run, 'metrics'>,
): (() => Promise<void>) | undefined {
  if (binding?.acceptedAt) return undefined;
  return async () => {
    if (
      run.metrics.runnerSessionId &&
      !(await slotFileExists(vars, `${taskDir}/artifacts/harness-provenance.json`))
    )
      return;
    await verifyHostedTaskOnSlot(vars, taskDir);
  };
}
