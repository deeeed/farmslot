// The two processes a fixture push starts on the gateway's own host.
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

let ownStart: Promise<string> | undefined;

/** When this process started, as `ps` prints it: tells a reused pid from this gateway. */
export function processStart(): Promise<string> {
  ownStart ??= execFile('ps', ['-o', 'lstart=', '-p', String(process.pid)]).then(({ stdout }) =>
    stdout.trim(),
  );
  return ownStart;
}

/** The archive `fixture-install.py` packs from a manifest. */
export async function runFixturePacker(
  installer: string,
  manifest: string,
  options: { maxBuffer: number; signal: AbortSignal },
): Promise<Buffer> {
  const { stdout } = await execFile('python3', ['-I', installer, 'pack', manifest], {
    encoding: 'buffer',
    ...options,
  });
  return stdout;
}
