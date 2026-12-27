import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { NativeProcessExitEvidence } from '@farmslot/protocol';

import { resolveRunnerLaunchCommand } from './node-entrypoint.js';
import { NativeProcessTree, type ProcessIdentity } from './process-tree.js';
import type { NativeProcessSandbox } from './review-sandbox.js';
import { NativeStderrCapture } from './stderr.js';

// Wait for the host's durable process registration before executing the native binary.
// Reading one byte leaves all subsequent native JSON on stdin untouched.
const registeredLaunch = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
if (fs.readSync(0, Buffer.alloc(1), 0, 1, null) !== 1) process.exit(1);
let child;
process.on('SIGTERM', () => child?.kill('SIGTERM'));
child = spawn(process.argv[2], process.argv.slice(3), { stdio: 'inherit' });
child.on('error', error => { process.stderr.write(error.message); process.exit(1); });
child.on('exit', (code, signal) => {
  if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); }
  else process.exit(code ?? 1);
});
`;

const NATIVE_EVENT_LIMIT = 1024 * 1024;

/**
 * Runners echo each image or document they read into their event stream as base64; Claude sends
 * it twice per Read. The runner keeps the file, so the host's copy of a line that is too large
 * keeps only each payload's size, both for recording and for handling the message.
 */
function withoutBase64Payloads(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBase64Payloads);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => [
      key,
      typeof item === 'string' && (key === 'base64' || (key === 'data' && record.type === 'base64'))
        ? `[base64 data omitted: ${Buffer.byteLength(item, 'base64')} bytes]`
        : withoutBase64Payloads(item),
    ]),
  );
}

/** JSON framing only. Human-readable stderr never supplies session state. */
/**
 * The runner answered a request with an error, or its adapter refused before writing it: the
 * runner did not take it. Any other failure (exit, timeout) leaves acceptance unknown.
 */
export class NativeRequestRefused extends Error {}

function buildRegisteredLaunchArgs(
  identity: string,
  executable: string,
  args: string[],
  processSandbox?: NativeProcessSandbox,
): string[] {
  const launch = resolveRunnerLaunchCommand(executable, args);
  return [
    '-e',
    registeredLaunch,
    '--',
    identity,
    ...(processSandbox ? [processSandbox.executable, ...processSandbox.args] : []),
    launch.command,
    ...launch.args,
  ];
}

/** `detachedGroupsAlive`: whether a detached group the process must also stop still exists. */
export type NativeProcessSpawned = (
  pid: number,
  identity: string,
  detachedGroupsAlive?: () => boolean,
) => void;

export class JsonLineProcess {
  readonly child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private tree?: NativeProcessTree;
  private treeCreation?: Promise<NativeProcessTree>;
  private stopObservingTree?: () => void;
  private stopObservingAbort?: () => void;
  /** Records written before the launch gate opened; undefined once it is open. */
  private gateRecords?: string[] = [];
  private closed = false;
  private finish!: () => void;
  private finished = new Promise<void>((resolve) => {
    this.finish = resolve;
  });
  private cleanupError?: Error;
  private cleanupStarted = false;
  private stopTimer?: NodeJS.Timeout;
  private closing = false;
  private failure?: Error;
  private readonly stderr: NativeStderrCapture;
  private readonly invalidStdout: string[] = [];
  private readonly includeDetachedGroups: boolean;
  private readonly onProcessSnapshot?: (snapshot: ProcessIdentity[]) => void;
  private exitCode: number | null = null;
  private exitSignal: string | null = null;
  private pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();

  constructor(
    executable: string,
    args: string[],
    options: {
      cwd: string;
      env?: NodeJS.ProcessEnv;
      onSpawn?: NativeProcessSpawned;
      onProcessSnapshot?: (snapshot: ProcessIdentity[]) => void;
      signal?: AbortSignal;
      processSandbox?: NativeProcessSandbox;
      includeDetachedGroups?: boolean;
    },
    onMessage: (message: Record<string, unknown>) => void,
    private readonly onExit: (
      error: Error | undefined,
      processStopped: boolean,
      evidence: NativeProcessExitEvidence,
    ) => void,
  ) {
    this.stderr = new NativeStderrCapture(options.env ?? process.env);
    this.includeDetachedGroups = options.includeDetachedGroups ?? false;
    this.onProcessSnapshot = options.onProcessSnapshot;
    const identity = `farmslot-native-${randomUUID()}`;
    this.child = spawn(
      process.execPath,
      buildRegisteredLaunchArgs(identity, executable, args, options.processSandbox),
      {
        cwd: options.cwd,
        env: options.env,
        stdio: 'pipe',
        detached: true,
      },
    );
    this.child.stderr.on('data', (chunk: Buffer) => this.stderr.write(chunk));
    this.child.stderr.on('end', () => this.stderr.end());
    // Records end at LF only. readline also ends lines at U+2028 and U+2029, which a
    // JSON string may carry unescaped, so runner text containing them broke the session.
    let buffered = '';
    const receive = (line: string) => {
      if (this.closed) return;
      let message: Record<string, unknown>;
      try {
        const decoded: unknown = JSON.parse(line);
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw new Error('Native protocol messages must be objects');
        }
        message = decoded as Record<string, unknown>;
      } catch (error) {
        if (line.trim()) {
          // Omit oversized lines rather than retaining a possibly truncated secret.
          this.invalidStdout.push(
            line.length > 4096
              ? '[stdout line omitted: too long]'
              : this.stderr.redact(line.replace(/\r$/, '')),
          );
          if (this.invalidStdout.length > 10) this.invalidStdout.shift();
        }
        const failure = Object.assign(
          new Error('Native runner emitted invalid JSON', { cause: error }),
          { stdoutLines: [...this.invalidStdout] },
        );
        this.fail(failure);
        this.beginStop();
        return;
      }
      // Matched replies can carry retained thread history and do not enter the event journal.
      if (typeof message.id === 'number' && !message.method && this.pending.has(message.id)) {
        const request = this.pending.get(message.id)!;
        clearTimeout(request.timer);
        this.pending.delete(message.id);
        if (message.error) request.reject(new NativeRequestRefused(JSON.stringify(message.error)));
        else request.resolve(message.result);
        return;
      }
      if (Buffer.byteLength(line) > NATIVE_EVENT_LIMIT) {
        message = withoutBase64Payloads(message) as Record<string, unknown>;
      }
      // Adapters need complete control messages and schema-bound results.
      // The session recorder bounds diagnostic payloads after interpreting them.
      try {
        onMessage(message);
      } catch (error) {
        // A malformed runner event terminates its own session, not the gateway.
        this.fail(new Error('Native runner protocol event failed', { cause: error }));
        this.beginStop();
      }
    };
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      // Search only the new chunk: rescanning the whole buffer is quadratic in record size.
      let start = 0;
      for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
        const line = buffered + chunk.slice(start, end);
        buffered = '';
        start = end + 1;
        receive(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
      buffered += chunk.slice(start);
    });
    // A final record without a trailing newline still counts, as it did with readline.
    this.child.stdout.on('end', () => {
      if (buffered) receive(buffered);
      buffered = '';
    });
    this.child.on('error', (error) => {
      this.fail(error);
      this.beginCleanup();
    });
    this.child.on('exit', (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      this.fail(
        this.failure ??
          // Native signal handlers may return the conventional 128 + SIGTERM exit code.
          (this.closing &&
          (code === 0 || code === 143 || signal === 'SIGTERM' || signal === 'SIGKILL')
            ? undefined
            : new Error(`Native runner exited: code=${code}, signal=${signal}`)),
      );
      // Do not await close: descendants can retain inherited stdio after the runner exits.
      this.beginCleanup();
    });
    this.child.stdin.on('error', (error) => {
      this.fail(error);
      this.beginStop();
    });
    try {
      const pid = this.child.pid;
      if (pid) {
        // The registered launch waits for the gate newline before starting the runner. Reading
        // the root's identity is a `ps` that a loaded host makes slow, so it runs off the event
        // loop and records written meanwhile wait behind the gate.
        this.treeCreation = NativeProcessTree.create(pid, { gated: true });
        void this.treeCreation.then(
          (tree) => {
            // Stopped or failed meanwhile: cleanup kills the gated root, and the runner never starts.
            if (this.closed) return;
            try {
              this.tree = tree;
              this.stopObservingTree = tree.observe((error) => {
                // Loss of process ownership evidence fails this session and its cleanup claim.
                this.beginCleanup(new Error('Native process census failed', { cause: error }));
              }, options.onProcessSnapshot);
              options.onSpawn?.(pid, identity, () => this.detachedGroupsAlive());
              options.onProcessSnapshot?.(tree.snapshot());
              if (!this.closed) this.openGate();
            } catch (error) {
              this.fail(error instanceof Error ? error : new Error(String(error)));
              this.beginCleanup();
            }
          },
          (error: unknown) => {
            this.fail(error instanceof Error ? error : new Error(String(error)));
            this.beginCleanup();
          },
        );
      } else this.openGate();
      if (options.signal) {
        const abort = () => this.beginStop();
        options.signal.addEventListener('abort', abort, { once: true });
        this.stopObservingAbort = () => options.signal!.removeEventListener('abort', abort);
        if (options.signal.aborted) abort();
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      this.beginCleanup();
      throw error;
    }
  }

  private fail(error: Error | undefined): void {
    this.failure ??= error;
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error ?? new Error('Native runner closed'));
    }
    this.pending.clear();
  }

  write(message: unknown): void {
    if (this.closed) throw new Error('Native runner is closed');
    // Escaped separators are the same JSON, and a runner that frames with readline keeps them.
    const record = JSON.stringify(message).replace(/[\u2028\u2029]/g, (separator) =>
      separator === '\u2028' ? '\\u2028' : '\\u2029',
    );
    if (this.gateRecords) this.gateRecords.push(`${record}\n`);
    else this.child.stdin.write(`${record}\n`);
  }

  /** The launch gate's newline, then the records written while it was closed, in order. */
  private openGate(): void {
    const records = this.gateRecords ?? [];
    this.gateRecords = undefined;
    this.child.stdin.write(`\n${records.join('')}`);
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Native request timed out: ${method}; acceptance is unknown`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private closePromise?: Promise<void>;
  close(): Promise<void> {
    this.beginStop();
    return (this.closePromise ??= this.finished.then(() => {
      if (this.cleanupError) throw this.cleanupError;
    }));
  }

  async verifyStoppedProcessTree(): Promise<boolean> {
    if (!this.cleanupStarted || (this.exitCode === null && this.exitSignal === null)) return false;
    await this.finished;
    return this.ownedTreeIsEmpty();
  }

  private detachedGroupsAlive(): boolean {
    return this.includeDetachedGroups && this.tree?.detachedGroupsAlive() === true;
  }

  private async ownedTreeIsEmpty(): Promise<boolean> {
    return this.tree
      ? this.tree.empty({ includeDetachedGroups: this.includeDetachedGroups })
      : this.gatedRootExited();
  }

  private beginStop(): void {
    if (this.closing || this.cleanupStarted) return;
    this.closing = true;
    this.fail(undefined);
    // No native binary has started while the registration gate is closed.
    if (this.gateRecords) return this.beginCleanup();
    void (this.tree?.terminate() ?? Promise.resolve()).then(
      () => {
        if (!this.cleanupStarted) this.stopTimer = setTimeout(() => this.beginCleanup(), 3_000);
      },
      (error: unknown) =>
        this.beginCleanup(new Error('Native termination failed', { cause: error })),
    );
  }

  /** Internal completion never rejects; callers of close receive any cleanup failure. */
  private beginCleanup(error?: Error): void {
    if (this.cleanupStarted) return;
    this.cleanupStarted = true;
    this.cleanupError = error;
    this.fail(error);
    this.stopObservingTree?.();
    clearTimeout(this.stopTimer);
    void this.cleanGroup().then(
      () => this.settle(),
      (cleanupError: unknown) => {
        this.cleanupError = new Error(
          `Native child cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          { cause: cleanupError },
        );
        this.settle();
      },
    );
  }

  private settle(): void {
    this.stopObservingAbort?.();
    this.stderr.end();
    // Detach host pipe handles even when cleanup failed and a descendant retained them.
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    try {
      const failure = this.cleanupError ?? this.failure;
      const stderrTail = this.stderr.snapshot();
      const stdoutLines = [...this.invalidStdout];
      const redactedFailure = failure
        ? Object.assign(new Error(this.stderr.redact(failure.message)), {
            ...(stderrTail.length ? { stderrTail } : {}),
            ...(stdoutLines.length ? { stdoutLines } : {}),
          })
        : undefined;
      try {
        // Recovery rechecks the recorded processes, so record any that only cleanup discovered.
        if (this.cleanupError && this.tree) this.onProcessSnapshot?.(this.tree.snapshot());
      } finally {
        this.onExit(redactedFailure, !this.cleanupError, {
          exitCode: this.exitCode,
          signal: this.exitSignal,
          stderrTail,
        });
      }
    } catch (error) {
      // The owner could not record completion. Surface that failure to close's caller.
      this.cleanupError = new Error('Native process completion could not be recorded', {
        cause: error,
      });
    } finally {
      this.finish();
    }
  }

  private gatedRootExited(): boolean {
    return (
      this.gateRecords !== undefined &&
      (this.child.exitCode !== null || this.child.signalCode !== null)
    );
  }

  private async cleanGroup(): Promise<void> {
    // An exited root behind the unopened gate never started a native descendant.
    if (!this.child.pid || this.gatedRootExited()) return;
    if (!this.tree && this.treeCreation) {
      try {
        // Cancellation must retain the identity read's ownership evidence before cleanup.
        this.tree = await this.treeCreation;
        if (this.gatedRootExited()) return;
      } catch (error) {
        this.child.kill('SIGKILL');
        throw new Error('Native process ownership could not be established', { cause: error });
      }
    }
    if (!this.tree) {
      // The launch gate is still closed, so no native descendants have started.
      this.child.kill('SIGKILL');
      throw new Error('Native process ownership could not be established');
    }
    let stopError: unknown;
    try {
      await this.tree.stop({ includeDetachedGroups: this.includeDetachedGroups });
    } catch (error) {
      // A group can disappear while shutdown snapshots are being taken. Accept
      // cleanup only after fresh OS evidence proves every tracked process and
      // the original group are absent; otherwise retain the stop failure.
      stopError = error;
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (
        (await this.ownedTreeIsEmpty()) &&
        (this.child.exitCode !== null || this.child.signalCode !== null)
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (stopError) throw stopError;
    throw new Error('Native child processes did not stop');
  }
}
