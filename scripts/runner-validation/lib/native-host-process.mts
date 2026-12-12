// The supervisor and host processes of a fixture's native home, for proofs that make them go away.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { alive, poll } from './isolated-stack.mjs';

export interface NativeHostProcesses {
  supervisor: number;
  host: number;
}

/** The ready host of `native`, checked to be the fixture's before anything signals it. */
export function runningNativeHost(native: string): NativeHostProcesses | undefined {
  const pidIn = (file: string) =>
    (JSON.parse(readFileSync(path.join(native, file), 'utf8')) as { pid: number }).pid;
  if (!['host.json', 'ready.json'].every((file) => existsSync(path.join(native, file))))
    return undefined;
  const found = { supervisor: pidIn('host.json'), host: pidIn('ready.json') };
  for (const pid of Object.values(found)) {
    if (!alive(pid)) return undefined;
    const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    const command = ps.stdout.trim();
    // It exited since, or was killed and is still exiting, which ps names "(node)".
    if ((ps.status === 1 && !alive(pid)) || /^\(.*\)$/.test(command)) return undefined;
    assert(command.includes(native), `process ${pid} is not the fixture's: ${command}`);
  }
  return found;
}

export const nativeHostStopped = (host: NativeHostProcesses) =>
  poll(
    'the host to stop',
    async () => (!alive(host.supervisor) && !alive(host.host) ? true : undefined),
    20_000,
  );

/** Waits for another host than `previous`; returns it and the seconds since `from`. */
export async function nativeHostBack(native: string, previous: NativeHostProcesses, from: number) {
  const host = await poll(
    'the native host to come back',
    async () => {
      const found = runningNativeHost(native);
      return found && found.supervisor !== previous.supervisor ? found : undefined;
    },
    90_000,
  );
  return { ...host, seconds: Math.round((Date.now() - from) / 1000) };
}
