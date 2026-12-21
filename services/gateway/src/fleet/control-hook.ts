// Sending a resource's boot/shutdown/relaunch hook to the node that owns its slot.
import type { SlotVars } from '../core/index.js';
import {
  ResourceCommandUnavailableError,
  ResourceHookNotSentError,
} from '../core/resource-command-error.js';
import { controlWaitOpts } from '../node-support/delivery-wait.js';
import { resolveRemoteFarmCommand } from '../node-support/remote-command.js';

import type { ConnectedNode } from './machine-registry.js';
import { sendNodeRequest } from './node-rpc.js';
import { isNodeRequestNotAcceptedError } from './node-transport-errors.js';

/** The hook's exit, or why it could not be sent. `hookSent: false` means it certainly never ran. */
export type ControlHookResult =
  | { exec: { stdout: string; stderr: string; exitCode: number } }
  | { exec?: undefined; detail: string; hookSent?: false };

export async function sendControlHook(
  node: ConnectedNode,
  slotVars: SlotVars,
  command: () => string,
  timeoutMs: number,
): Promise<ControlHookResult> {
  let cmd: string;
  try {
    cmd = await resolveRemoteFarmCommand(slotVars, command(), controlWaitOpts(timeoutMs));
  } catch (error) {
    return { detail: (error as Error).message, hookSent: false };
  }
  let dispatched = false;
  try {
    const exec = (await sendNodeRequest(
      node,
      'exec',
      { cmd, cwd: slotVars.repo, timeout: timeoutMs },
      {
        timeout: timeoutMs + 10_000,
        requireSameConnection: true,
        onRequestId: () => {
          dispatched = true;
        },
      },
    )) as { stdout: string; stderr: string; exitCode: number };
    return { exec };
  } catch (error) {
    // Once dispatched, the hook ran or may have, unless the node refused it.
    const neverRan = !dispatched || isNodeRequestNotAcceptedError(error);
    return { detail: (error as Error).message, ...(neverRan ? { hookSent: false } : {}) };
  }
}

/** Runs the health check a hook waits for; a machine that cannot answer it was sent no hook. */
export async function healthBeforeHook<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    if (error instanceof ResourceCommandUnavailableError)
      throw new ResourceHookNotSentError(error.message, { cause: error });
    throw error;
  }
}
