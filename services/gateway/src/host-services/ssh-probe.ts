import { spawn } from 'node:child_process';

import { SSH_CONNECT_OPTIONS, terminalSshArgs } from '../core/ssh-options.js';

const PROBE_TIMEOUT_MS = 8_000;
/** ssh's own exit status for a connection or authentication failure. */
const SSH_FAILED = 255;

/** Whether this host can run a command on `sshTarget` over SSH, decided within eight seconds. */
export function sshConnects(sshTarget: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    // ssh keeps the first value of an option, so the shorter timeout goes first.
    const args = ['-o', 'ConnectTimeout=5', ...SSH_CONNECT_OPTIONS, sshTarget, 'true'];
    const child = spawn('ssh', terminalSshArgs(args), {
      stdio: 'ignore',
      timeout: PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      // A host without an ssh client reaches nothing over SSH.
      if (error.code === 'ENOENT') resolve(false);
      else reject(error);
    });
    child.once('close', (code) => resolve(code !== null && code !== SSH_FAILED));
  });
}
