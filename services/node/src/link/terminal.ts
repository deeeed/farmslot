import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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

import { supportsPaneModeChangedEvents } from './tmux-control-pipe.js';
import { createTmuxControlWriter, parseTmuxAttachArgv } from './tmux-control-writer.js';

const execFileAsync = promisify(execFile);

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
/** How long a cleared screen waits for what replaces it. */
const CLEAR_HOLD_MS = 50;
const MAX_CLEAR_CHARS = 256;
const MAX_WRITTEN_STREAMS = 16;

/** Erases everything, erases from the top left, or scrolls a region that starts at the top away. */
const FULL_CLEAR_RE = /\x1b\[2J|\x1b\[(?:1;1)?H\x1b\[0?J|\x1b\[1;(\d+)r\x1b\[\1S/u;

/**
 * True for output that clears the screen and draws nothing. tmux forwards a program's clear at once
 * and the new screen when the program has finished it, so a viewer would show a blank screen between.
 */
function onlyClearsScreen(text: string): boolean {
  return (
    text.length <= MAX_CLEAR_CHARS &&
    FULL_CLEAR_RE.test(text) &&
    text.replace(/\x1b\[[?\d;]*[A-Za-z]/gu, '') === ''
  );
}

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
  let clearHold: ReturnType<typeof setTimeout> | undefined;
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
    clearTimeout(clearHold);
    clearHold = undefined;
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
    else if (onlyClearsScreen(bufferedText)) {
      flushTurn = undefined;
      clearHold ??= setTimeout(flushBuffered, CLEAR_HOLD_MS);
    } else flushBuffered();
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

/** The input channel opens beside the attach, so a key typed at once does not wait for it. */
function createTerminalWriter(
  client: pty.IPty,
  argv: string[],
  env: Record<string, string>,
  isClosed: () => boolean,
) {
  const attach = parseTmuxAttachArgv(argv);
  if (!attach) return createTerminalDirectWriter(client, isClosed);
  const tracker = sharedPaneInputSequenceTracker;
  const writer = createTmuxControlWriter({
    ...attach,
    // tmux finds no pane for `=name`; `=name:` is the active pane of that exact session.
    target: /^=[^:]+$/u.test(attach.target) ? `${attach.target}:` : attach.target,
    env,
    // Pane bindings stay under the name that `tmux.send` uses for the same terminal.
    tracker: {
      ...tracker,
      getBinding: (_target, stream) => tracker.getBinding(attach.target, stream),
      remember: (_target, pane, stream, n) => tracker.remember(attach.target, pane, stream, n),
    },
  });
  // A turn later, so that starting tmux again does not hold up the attach's own started event.
  setImmediate(() => writer.prewarm());
  return writer;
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

const tmuxTakesFeatures = new Map<string, boolean>();

/**
 * tmux brackets each screen update with DEC mode 2026 only for a client that declares `sync`, which
 * its defaults for `xterm*` do not. Without the brackets a viewer paints a full-screen repaint half
 * drawn, because it arrives in several reads. `-T` came with tmux 3.2, as pane mode events did.
 */
async function withSynchronizedOutput(
  argv: string[],
  env: Record<string, string>,
): Promise<string[]> {
  if (!parseTmuxAttachArgv(argv)) return argv;
  const [binary, ...rest] = argv;
  let supported = tmuxTakesFeatures.get(binary);
  if (supported === undefined) {
    try {
      const { stdout } = await execFileAsync(binary, ['-V'], { env, timeout: 2000 });
      supported = supportsPaneModeChangedEvents(stdout);
      tmuxTakesFeatures.set(binary, supported);
    } catch (error) {
      // The flag is optional: attach without it, and let the attach report an unusable tmux.
      console.warn(`[node-link] tmux version check failed for ${binary}: ${String(error)}`);
      supported = false;
    }
  }
  return supported ? [binary, '-T', 'sync', ...rest] : argv;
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
  const argv = await withSynchronizedOutput(input.argv, env);
  signal.throwIfAborted();
  const client = pty.spawn(argv[0], argv.slice(1), {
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
  const writer = createTerminalWriter(client, input.argv, env, () => stopped || exited);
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
      // Only a channel that failed to open beside the attach is opened again here.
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
