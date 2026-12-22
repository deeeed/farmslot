import * as pty from 'node-pty';

import {
  type ExecResult,
  NodeLinkFailure,
  type NodeLinkProcessInput,
  type NodeLinkProcessUpdate,
  type NodeLinkTerminalSize,
  type TerminalInputSequence,
} from '@farmslot/protocol';
import { ensureNodePtySpawnHelpersExecutable } from '@farmslot/protocol/node/node-pty-helper';

import { resolveLoginEnvironment } from '../commands/exec.js';
import { prepareLiteralTerminalPayload } from '../commands/terminal-input.js';
import { sharedPaneInputSequenceTracker } from '../commands/terminal-input-tracker.js';

import { createTmuxControlWriter, parseTmuxAttachArgv } from './tmux-control-writer.js';

export interface NodeLinkTerminal {
  result: Promise<ExecResult>;
  resize(size: NodeLinkTerminalSize): void;
  /** Writes sanitized input to the pinned terminal target, deduped per `(stream, seq.n)`. */
  write(data: string, seq?: TerminalInputSequence, expectedPaneId?: string): Promise<boolean>;
}

/** Bounded sliding-window output flow control (replaces per-chunk stop-and-wait pause/resume). */
const PTY_HIGH_WATER_BYTES = 64 * 1024;
const PTY_LOW_WATER_BYTES = 16 * 1024;
/** Output below this rate is interactive and leaves in the turn it arrives. */
const PTY_BULK_BYTES = 8 * 1024;
const PTY_BULK_WINDOW_MS = 10;
/** The PTY hands over about 1 KiB per read; bulk reads share a frame until this long a pause. */
const PTY_BULK_PAUSE_MS = 0.2;
const PTY_FLUSH_BYTES = 64 * 1024;
const MAX_WRITTEN_STREAMS = 16;

function createTerminalOutputFlow(
  client: pty.IPty,
  maxOutputBytes: number,
  deliveryAbort: AbortController,
  initialDelivery: Promise<void>,
  output: (update: NodeLinkProcessUpdate, signal: AbortSignal) => Promise<void>,
  stop: (message: string) => void,
) {
  let delivery = initialDelivery;
  let inFlightBytes = 0;
  let bufferedText = '';
  let bufferedBytes = 0;
  let flushTurn: ReturnType<typeof setImmediate> | undefined;
  let readAt = 0;
  let windowStart = -Infinity;
  let windowBytes = 0;
  let paused = false;
  let tail = '';

  const maybeResume = () => {
    if (paused && inFlightBytes + bufferedBytes <= PTY_LOW_WATER_BYTES) {
      paused = false;
      client.resume();
    }
  };

  const enqueueDelivery = (text: string, bytes: number) => {
    inFlightBytes += bytes;
    const current = delivery.then(() =>
      output({ kind: 'output', stream: 'stdout', text }, deliveryAbort.signal),
    );
    delivery = current;
    void current.then(
      () => {
        inFlightBytes = Math.max(0, inFlightBytes - bytes);
        if (!deliveryAbort.signal.aborted) maybeResume();
      },
      (error: unknown) => {
        inFlightBytes = Math.max(0, inFlightBytes - bytes);
        if (!deliveryAbort.signal.aborted) {
          stop(
            `Terminal output delivery failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    );
  };

  const takeBuffered = () => {
    if (flushTurn) clearImmediate(flushTurn);
    flushTurn = undefined;
    const taken = { text: bufferedText, bytes: bufferedBytes };
    // Terminal output is streamed, not returned as an ever-growing transcript.
    tail = (tail + bufferedText).slice(-8000);
    bufferedText = '';
    bufferedBytes = 0;
    return taken;
  };

  const flushBuffered = () => {
    const { text, bytes } = takeBuffered();
    if (text) enqueueDelivery(text, bytes);
  };

  const flushOnPause = () => {
    const bulk = windowBytes >= PTY_BULK_BYTES;
    if (bulk && performance.now() - readAt < PTY_BULK_PAUSE_MS)
      flushTurn = setImmediate(flushOnPause);
    else flushBuffered();
  };

  return {
    push(text: string): void {
      const bytes = Buffer.byteLength(text);
      if (bytes > maxOutputBytes) {
        stop('Terminal output limit reached.');
        return;
      }
      bufferedText += text;
      bufferedBytes += bytes;
      readAt = performance.now();
      if (readAt - windowStart > PTY_BULK_WINDOW_MS) {
        windowStart = readAt;
        windowBytes = 0;
      }
      windowBytes += bytes;
      if (bufferedBytes >= PTY_FLUSH_BYTES) flushBuffered();
      else flushTurn ??= setImmediate(flushOnPause);
      if (!paused && inFlightBytes + bufferedBytes >= PTY_HIGH_WATER_BYTES) {
        paused = true;
        client.pause();
      }
    },
    flushForExit(): Promise<void> {
      flushBuffered();
      return delivery;
    },
    clear(): void {
      takeBuffered();
      paused = false;
    },
    getTail(): string {
      return tail;
    },
  };
}

function createTerminalDirectWriter(
  client: pty.IPty,
  isClosed: () => boolean,
): {
  write: NodeLinkTerminal['write'];
  prewarm(): void;
  close(): void;
} {
  const writtenSeqs = new Map<string, number>();
  return {
    async write(text: string, seq?: TerminalInputSequence): Promise<boolean> {
      if (isClosed())
        throw new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.');
      if (seq) {
        const previous = writtenSeqs.get(seq.stream);
        if (previous !== undefined && previous >= seq.n) return false;
      }
      const payload = prepareLiteralTerminalPayload(text);
      if (payload) client.write(payload);
      if (seq) {
        writtenSeqs.delete(seq.stream);
        writtenSeqs.set(seq.stream, seq.n);
        if (writtenSeqs.size > MAX_WRITTEN_STREAMS) {
          writtenSeqs.delete(writtenSeqs.keys().next().value!);
        }
      }
      return true;
    },
    prewarm() {},
    close() {},
  };
}

function buildTerminalEnv(
  mode: NodeLinkProcessInput['environment'],
  login: NodeJS.ProcessEnv,
): Record<string, string> {
  const source =
    mode === 'login' ? { ...process.env, ...login } : { ...process.env, PATH: login.PATH };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && !['FORCE_COLOR', 'SHLVL', 'PWD', 'OLDPWD', '_'].includes(name))
      env[name] = value;
  return env;
}

/** Owns only the attached client process. Detaching tmux leaves the worker running. */
export async function openNodeLinkTerminal(
  input: NodeLinkProcessInput,
  signal: AbortSignal,
  output: (update: NodeLinkProcessUpdate, signal: AbortSignal) => Promise<void>,
): Promise<NodeLinkTerminal> {
  if (!input.terminal)
    throw new NodeLinkFailure('INVALID_PARAMS', 'Terminal dimensions are required.');
  signal.throwIfAborted();
  const login = await resolveLoginEnvironment();
  signal.throwIfAborted();
  const env = buildTerminalEnv(input.environment, login);
  ensureNodePtySpawnHelpersExecutable(import.meta.url);
  const client = pty.spawn(input.argv[0], input.argv.slice(1), {
    name: 'xterm-256color',
    cwd: input.cwd,
    env,
    cols: input.terminal.cols,
    rows: input.terminal.rows,
  });
  const deliveryAbort = new AbortController();
  let reason: string | undefined;
  let stopped = false;
  let exited = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let flow!: ReturnType<typeof createTerminalOutputFlow>;
  const tmuxAttach = parseTmuxAttachArgv(input.argv);
  const writer = tmuxAttach
    ? createTmuxControlWriter({ ...tmuxAttach, env, tracker: sharedPaneInputSequenceTracker })
    : createTerminalDirectWriter(client, () => stopped || exited);
  const stop = (message: string) => {
    if (stopped) return;
    stopped = true;
    reason = message;
    writer.close();
    flow?.clear();
    deliveryAbort.abort(new NodeLinkFailure('TERMINAL_CLOSED', message));
    client.resume();
    if (!exited) {
      client.kill('SIGHUP');
      killTimer = setTimeout(() => {
        if (!exited) client.kill('SIGKILL');
      }, 1000);
      killTimer.unref();
    }
  };
  const abort = () => stop('Terminal attachment cancelled.');
  signal.addEventListener('abort', abort, { once: true });
  // Start paused so the structured started event precedes terminal data.
  client.pause();
  const startedDelivery = output(
    { kind: 'started', stream: 'stdout', text: '' },
    deliveryAbort.signal,
  );
  flow = createTerminalOutputFlow(
    client,
    input.maxOutputBytes,
    deliveryAbort,
    startedDelivery,
    output,
    stop,
  );
  const result = new Promise<ExecResult>((resolve) => {
    const timeout = setTimeout(() => stop('Terminal attachment timed out.'), input.timeoutMs);
    timeout.unref();
    const data = client.onData((text) => {
      if (stopped) return;
      flow.push(text);
      // The first screen is on its way: get the input channel ready before the first key.
      writer.prewarm();
    });
    const exit = client.onExit(({ exitCode }) => {
      exited = true;
      writer.close();
      data.dispose();
      exit.dispose();
      const finish = () => {
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        signal.removeEventListener('abort', abort);
        resolve({
          exitCode: signal.aborted ? 130 : reason ? 1 : exitCode,
          stdout: flow.getTail(),
          stderr: reason ?? '',
        });
      };
      // Process exit does not prove the final output reached its consumer.
      void flow.flushForExit().then(finish, (error: unknown) => {
        stop(
          `Terminal output delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        finish();
      });
    });
    void startedDelivery.then(
      () => {
        if (!stopped) client.resume();
      },
      (error: unknown) => {
        stop(
          `Terminal start delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  });
  if (signal.aborted) abort();
  return {
    result,
    resize: (size) => {
      if (stopped || exited)
        throw new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.');
      client.resize(size.cols, size.rows);
    },
    write: (data, seq, expectedPaneId) => {
      if (stopped || exited)
        return Promise.reject(
          new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.'),
        );
      return writer.write(data, seq, expectedPaneId);
    },
  };
}
