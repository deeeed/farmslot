export interface StdoutEpipeTarget {
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
  write?: NodeJS.WriteStream['write'];
}

/**
 * Suppress EPIPE on stdout (e.g. `farmslot ... --json | head`) without calling
 * `process.exit`, so active commands still run `finally` cleanup and preserve
 * non-zero exit codes. Subsequent writes become no-ops; non-EPIPE errors rethrow.
 */
export function installStdoutEpipeHandler(stdout: StdoutEpipeTarget = process.stdout): {
  isBroken: () => boolean;
} {
  let broken = false;
  if (typeof stdout.write === 'function') {
    const originalWrite = stdout.write.bind(stdout);
    const guardedWrite: NodeJS.WriteStream['write'] = (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ): boolean => {
      if (!broken) {
        if (typeof encodingOrCb === 'function') {
          return originalWrite(chunk, encodingOrCb);
        }
        return originalWrite(chunk, encodingOrCb, cb);
      }
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      callback?.(null);
      return true;
    };
    stdout.write = guardedWrite;
  }
  stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || (broken && err?.code === 'ERR_STREAM_DESTROYED')) {
      broken = true;
      return;
    }
    throw err;
  });
  return { isBroken: () => broken };
}

export class OutputContext {
  readonly json: boolean;

  constructor(json: boolean) {
    this.json = json;
  }

  writeJson(data: unknown): void {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  }

  write(text: string): void {
    process.stdout.write(text);
  }

  error(msg: string): void {
    process.stderr.write(`Error: ${msg}\n`);
  }

  /** Print a failure and fail the process; when the error carries a userAction, teach the escape. */
  failure(err: unknown): void {
    this.error(err instanceof Error ? err.message : String(err));
    const userAction = (err as { userAction?: unknown })?.userAction;
    if (typeof userAction === 'string' && userAction.length > 0) {
      process.stderr.write(`Next: ${userAction}\n`);
    }
    // A printed failure must never exit 0 — silent-success was the root of the
    // 2026-07-09 onboarding incident.
    process.exitCode = 1;
  }
}
