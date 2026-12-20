// gateway-host-probes.ts: process and socket facts the gateway service host reads from macOS.
import { spawnSync } from 'node:child_process';

import type { Listener } from './gateway-service.js';

/**
 * The listening sockets on a TCP port from `lsof -F pn`: a `p<pid>` line per process, then an
 * `n<address>:<port>` line per socket. Only lsof's documented no-match (exit 1, no output)
 * means nothing listens; any other failure leaves ownership unknown and throws.
 */
export function parseLsofListeners(output: string): Listener[] {
  const listeners: Listener[] = [];
  let pid = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) {
      const name = line.slice(1);
      const host = name.slice(0, name.lastIndexOf(':'));
      listeners.push({ pid, address: host.replace(/^\[(.*)\]$/, '$1') });
    }
  }
  return listeners;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists under another user. ESRCH: gone.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

export function processStartTime(pid: number): string | null {
  // The C locale, so the date reads the same from every shell and Date.parse accepts it.
  const env = { ...process.env, LC_ALL: 'C' };
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env });
  if (result.error || result.status !== 0) return null;
  const started = result.stdout.trim();
  return started || null;
}

/** When a process started, in epoch milliseconds (whole seconds), or null when it cannot be read. */
export function processStartedAt(pid: number): number | null {
  const started = Date.parse(processStartTime(pid) ?? '');
  return Number.isNaN(started) ? null : started;
}
