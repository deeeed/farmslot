import { type ChildProcessByStdio, spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/**
 * Spawn with stdout and stderr piped. Given `stdin`, the text is written to the
 * command's stdin and closed, so a payload never needs to ride on argv. A command
 * that exits before reading raises EPIPE, which its exit status already reports;
 * any other stdin failure reaches the process `error` handler.
 */
export function spawnWithStdin(
  executable: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
  stdin?: string,
): ChildProcessByStdio<Writable | null, Readable, Readable> {
  if (stdin === undefined)
    return spawn(executable, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const proc = spawn(executable, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') proc.emit('error', error);
  });
  proc.stdin.end(stdin);
  return proc;
}
