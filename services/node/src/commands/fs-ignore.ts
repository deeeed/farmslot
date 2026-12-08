import { spawn } from 'node:child_process';

import { expandTilde } from '@farmslot/capabilities/fs-watch';

const CHECK_IGNORE_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.quotePath=false',
  '-c',
  'core.fsmonitor=false',
  'check-ignore',
  '--stdin',
  '-z',
] as const;

// Pipes NUL-delimited names via stdin (never a shell string) so filenames
// containing quotes, spaces, `$`, backticks, or non-ASCII bytes are safe.
export async function fsCheckIgnore(params: {
  repoPath: string;
  names: string[];
}): Promise<{ ignored: string[] }> {
  if (params.names.length === 0) return { ignored: [] };
  const cwd = expandTilde(params.repoPath);
  return new Promise((resolve) => {
    const proc = spawn('git', [...CHECK_IGNORE_ARGS], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let inputFailed = false;
    proc.stdin.on('error', () => {
      inputFailed = true;
    });
    proc.stdout.on('data', (d: Buffer) => chunks.push(d));
    proc.on('close', (code) => {
      resolve({
        ignored:
          inputFailed || (code !== 0 && code !== 1)
            ? []
            : Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean),
      });
    });
    proc.on('error', () => resolve({ ignored: [] }));
    proc.stdin.end(`${params.names.join('\0')}\0`);
  });
}
