import { createHash } from 'node:crypto';
import path from 'node:path';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';
import { blindLaunchShellCommand } from '../evals/blind-launch-shell.js';
import { commandIncludesFarmPath } from '../fleet/farm-paths.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';

import type { SlotVars } from './config.js';
import { isLocal } from './exec.js';
import { currentSlotCommandExecutor } from './exec-scope.js';
import { shellExpressionForRemotePath } from './remote-paths.js';
import { slotMkdir, slotWriteFileAtomic } from './slot-io.js';

/**
 * Resolve remote farm script references on an unwrapped launch command before it
 * is wrapped in `bash -lc '...'` or written to a launch script file.
 */
export async function resolveRemoteLaunchCommand(vars: SlotVars, command: string): Promise<string> {
  if (
    !currentSlotCommandExecutor() &&
    (!isLocal(vars.host, vars.machine) || usesNodeLink(vars.machine)) &&
    commandIncludesFarmPath(command, vars)
  ) {
    const { resolveRemoteFarmCommand } = await import('../node-support/remote-command.js');
    return resolveRemoteFarmCommand(vars, command);
  }
  return command;
}

/**
 * Keep launch bytes out of tmux's size-limited client command transport.
 * A blind trial's body (blindLaunchScript) passes the names its worker may receive.
 */
export async function writeTmuxLaunchScript(
  vars: SlotVars,
  target: string,
  command: string,
  blindEnvironment?: readonly string[],
  options?: { resolved?: boolean },
): Promise<string> {
  // execOnSlot can no longer see farm references hidden inside the file.
  // Preserve its remote support selection before publishing the launch bytes;
  // owned executors already supply their complete execution contract.
  if (!options?.resolved) {
    command = await resolveRemoteLaunchCommand(vars, command);
  }
  // Transport files belong to the slot's default runtime, independent of task
  // evidence or project runtime overrides. Hash exact window/pane targets so
  // role names cannot escape the directory or collide after sanitization.
  const dir = runnerLaunchDir(vars.remoteRepo);
  const file = path.posix.join(dir, `${createHash('sha256').update(target).digest('hex')}.sh`);
  await slotMkdir(vars, dir);
  await slotWriteFileAtomic(vars, file, `#!/bin/bash\n${command}\n`, { mode: 0o600 });
  return blindEnvironment
    ? blindLaunchShellCommand(shellExpressionForRemotePath(file), blindEnvironment)
    : `bash ${shellExpressionForRemotePath(file)}`;
}
