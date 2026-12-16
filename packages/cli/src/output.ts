export interface StdoutEpipeTarget {
  on(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
  write?: NodeJS.WriteStream['write'];
}

export interface StdoutEpipeGuard {
  isBroken: () => boolean;
  onClose: (listener: () => void) => () => void;
}

const stdoutCloseListeners = new Set<() => void>();
let processStdoutBroken = false;

/**
 * Subscribe to `process.stdout` EPIPE close events so streaming/follow commands
 * can abort child processes or subscriptions promptly instead of hanging.
 */
export function onStdoutClosed(listener: () => void): () => void {
  if (processStdoutBroken) {
    listener();
    return () => {};
  }
  stdoutCloseListeners.add(listener);
  return () => {
    stdoutCloseListeners.delete(listener);
  };
}

export function isStdoutClosed(): boolean {
  return processStdoutBroken;
}

/**
 * Suppress EPIPE on stdout (e.g. `farmslot ... --json | head`) without calling
 * `process.exit`, so active commands still run `finally` cleanup and preserve
 * non-zero exit codes. Subsequent writes become no-ops; non-EPIPE errors rethrow.
 */
export function installStdoutEpipeHandler(
  stdout: StdoutEpipeTarget = process.stdout,
): StdoutEpipeGuard {
  let broken = false;
  const localCloseListeners = new Set<() => void>();
  const notifyClosed = () => {
    if (broken) return;
    broken = true;
    for (const listener of [...localCloseListeners]) listener();
    localCloseListeners.clear();
    if (stdout === process.stdout) {
      processStdoutBroken = true;
      for (const listener of [...stdoutCloseListeners]) listener();
      stdoutCloseListeners.clear();
    }
  };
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
      notifyClosed();
      return;
    }
    throw err;
  });
  return {
    isBroken: () => broken,
    onClose: (listener: () => void) => {
      if (broken) {
        listener();
        return () => {};
      }
      localCloseListeners.add(listener);
      return () => {
        localCloseListeners.delete(listener);
      };
    },
  };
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

  /** Human diagnostics: stdout normally, stderr under --json so stdout stays one JSON document. */
  notice(text: string): void {
    (this.json ? process.stderr : process.stdout).write(text);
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
