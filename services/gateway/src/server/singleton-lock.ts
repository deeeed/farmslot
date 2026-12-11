import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH means stale lock; EPERM still means a live process owns the PID.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One gateway per Farmslot home: a pid lock file, taken over only from a dead owner. */
export function acquireGatewaySingletonLock(
  root: string,
  port: number,
  lockPath = currentFarmPaths('gateway').state.gatewayLock,
): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });

  for (;;) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}\n`, 'utf-8');
      return () => {
        if (!existsSync(lockPath)) return;
        const lockedPid = Number(readFileSync(lockPath, 'utf-8').trim());
        if (lockedPid === process.pid) unlinkSync(lockPath);
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      let existingPid: number;
      try {
        existingPid = Number(readFileSync(lockPath, 'utf-8').trim());
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw readErr;
      }
      if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
        if (processIsAlive(existingPid)) {
          throw new Error(
            `Gateway already running for ${root} on port ${port} (pid ${existingPid}). ` +
              `Stop the stale gateway before starting another instance to avoid split-brain run state.`,
            { cause: err },
          );
        }
      }
      // Existing lock is stale or malformed. Remove it and retry the atomic create;
      // if another process wins the race, the next openSync('wx') sees EEXIST.
      try {
        unlinkSync(lockPath);
      } catch (unlinkErr) {
        if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
      }
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
}
