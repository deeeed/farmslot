import { type SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { withMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';
import { agentRuntimeScriptForSlot } from '../tasks/agent-runtime-script.js';

const RECEIPT_CHECK_TIMEOUT_MS = 30_000;

const receiptCheck = `const {pathToFileURL}=require('node:url');
import(pathToFileURL(process.argv[1]).href).then((runtime)=>{
 runtime.checkTaskExecutionReceipt(process.argv[2]);
 process.stdout.write('admitted');
}).catch((error)=>{process.stderr.write(String(error.message));process.exitCode=1});`;

/**
 * Whether the slot's runtime accepts the task's receipt and pin allocation, without reading the
 * pin's tens of thousands of files. Anything but a clear yes is a no, an older runtime included.
 */
export async function taskReceiptAdmitted(vars: SlotVars, taskDir: string): Promise<boolean> {
  const script = await agentRuntimeScriptForSlot(vars, 'task-init-cli.mjs');
  const runtime = script.replace(/scripts\/[^/]+$/, 'dist/index.js');
  const command = farmNodeCommand(
    `-e ${shellQuote(receiptCheck)} ${shellQuote(runtime)} ${shellQuote(taskDir)}`,
  );
  const result = await execOnSlot(vars, withMachineEnv(command, vars), {
    timeout: RECEIPT_CHECK_TIMEOUT_MS,
  });
  return result.exitCode === 0 && result.stdout.trim() === 'admitted';
}
