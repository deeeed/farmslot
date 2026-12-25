import path from 'node:path';

import type { ExecOnSlotOptions, ExecResult } from '../core/exec.js';
import type { SlotVars } from '../core/index.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';

import type { NodeSupportIo } from './ensure.js';

/**
 * Run support-directory probes from a guaranteed-present cwd ('/') rather than
 * vars.remoteRepo: if the slot checkout is absent, spawning in vars.remoteRepo
 * fails with a misleading `spawn /bin/zsh ENOENT`.
 */
export const supportExecOpts = (opts?: ExecOnSlotOptions): ExecOnSlotOptions => ({
  ...opts,
  cwd: '/',
});

/**
 * The full retention inventory and the full checksum script grow with the farm. Send
 * large commands as files, rather than exceeding the shell's argv limit.
 */
export async function execSupportCommand(
  io: Pick<NodeSupportIo, 'exec' | 'writeFile'>,
  vars: SlotVars,
  supportRoot: string,
  command: string,
  opts?: ExecOnSlotOptions,
): Promise<ExecResult> {
  if (Buffer.byteLength(command) < 32_768) return io.exec(vars, command, supportExecOpts(opts));
  const prefix = path.posix.join(supportRoot, '.command.');
  const staged = await io.exec(
    vars,
    `mktemp ${shellExpressionForRemotePath(`${prefix}XXXXXX`)}`,
    supportExecOpts(),
  );
  const scriptPath = staged.stdout.trim();
  if (staged.exitCode !== 0 || !scriptPath.startsWith(prefix))
    throw new Error(`Node support command staging failed: ${staged.stderr}`);
  let execution: PromiseSettledResult<ExecResult>;
  try {
    await io.writeFile(vars, scriptPath, command);
    execution = {
      status: 'fulfilled',
      value: await io.exec(
        vars,
        `/bin/sh ${shellExpressionForRemotePath(scriptPath)}`,
        supportExecOpts(opts),
      ),
    };
  } catch (reason) {
    execution = { status: 'rejected', reason };
  }
  try {
    const cleaned = await io.exec(
      vars,
      `rm -f ${shellExpressionForRemotePath(scriptPath)}`,
      supportExecOpts({ timeout: 10_000 }),
    );
    if (cleaned.exitCode !== 0)
      throw new Error(`Node support command cleanup failed: ${cleaned.stderr}`);
  } catch (cleanupError) {
    if (execution.status === 'rejected')
      throw new AggregateError(
        [execution.reason, cleanupError],
        'Node support execution and cleanup failed',
        { cause: cleanupError },
      );
    throw cleanupError;
  }
  if (execution.status === 'rejected') throw execution.reason;
  return execution.value;
}
