import { type SlotVars } from '../../core/config.js';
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
