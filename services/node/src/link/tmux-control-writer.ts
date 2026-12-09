import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import path from 'node:path';

import {
  formatTerminalInputRecord,
  NodeLinkFailure,
  parseTerminalInputRecord,
  terminalInputRecordOption,
  type TerminalInputSequence,
} from '@farmslot/protocol';

import { prepareLiteralTerminalPayload } from '../commands/terminal-input.js';
import {
  createPaneInputSequenceTracker,
  type PaneInputSequenceTracker,
} from '../commands/terminal-input-tracker.js';

export const MAX_CONTROL_MODE_PAYLOAD_BYTES = 1024;
const CONTROL_COMMAND_TIMEOUT_MS = 4_000;
const SAFE_TMUX_TARGET_RE = /^[A-Za-z0-9_.:=%-]+$/u;

interface PendingControlReply {
  resolve(output: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ParsedTmuxAttach {
  binary: string;
  session: string;
  target: string;
  explicitPaneId?: string;
}

function parseVerifiedWorkerAttach(argv: readonly string[]): ParsedTmuxAttach | null {
  if (argv[1] !== 'if-shell' || argv[2] !== '-F' || argv[3] !== '-t' || !argv[4] || !argv[5]) {
    return null;
  }
  const session = /^=(.+):\d+\.\d+$/u.exec(argv[4])?.[1];
  const paneId = /#\{==:#\{pane_id\},(%\d+)\}/u.exec(argv[5])?.[1];
  if (!session || !paneId) return null;
  return { binary: argv[0]!, session, target: paneId, explicitPaneId: paneId };
}

/** Extract tmux session and optional pinned pane/select target from a linked-PTY argv. */
export function parseTmuxAttachArgv(argv: readonly string[]): ParsedTmuxAttach | null {
  if (!argv[0] || path.basename(argv[0]) !== 'tmux') return null;
  const verified = parseVerifiedWorkerAttach(argv);
  if (verified) return verified;
  let session: string | undefined;
  let selectTarget: string | undefined;
  let explicitPaneId: string | undefined;
  for (let i = 1; i < argv.length - 2; i += 1) {
    if (argv[i + 1] !== '-t' || !argv[i + 2]) continue;
    const token = argv[i]!;
    const arg = argv[i + 2]!;
    if (token === 'attach-session' || token === 'attach') {
      session = arg.replace(/^=/, '');
    } else if (token === 'select-pane') {
      selectTarget = arg;
      if (/^%\d+$/u.test(arg)) explicitPaneId = arg;
    } else if (token === 'select-window') {
      selectTarget ??= arg;
    }
  }
  if (!session) return null;
  return {
    binary: argv[0],
    session,
    target: explicitPaneId ?? selectTarget ?? `=${session}`,
    ...(explicitPaneId ? { explicitPaneId } : {}),
  };
}

function encodeHexBytes(text: string): string {
  const hex = Buffer.from(text, 'utf8').toString('hex');
  const parts: string[] = [];
  for (let i = 0; i < hex.length; i += 2) parts.push(hex.slice(i, i + 2));
  return parts.join(' ');
}

interface ControlPipe {
  send(line: string): Promise<string>;
  close(reason: string): void;
}

function openTmuxControlPipe(
  binary: string,
  session: string,
  baseEnv: Record<string, string>,
  onReset: () => void,
): { pipe: ControlPipe; initialAttach: Promise<string> } {
  const env = { ...baseEnv };
  delete env.TMUX;
  const child: ChildProcessWithoutNullStreams = spawn(
    binary,
    ['-C', 'attach-session', '-f', 'no-output', '-t', `=${session}`],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdoutBuffer = '';
  let inBlock = false;
  let blockLines: string[] = [];
  let alive = true;
  const pending: PendingControlReply[] = [];

  const teardown = (reason: string) => {
    if (!alive) return;
    alive = false;
    onReset();
    while (pending.length > 0) {
      const entry = pending.shift()!;
      clearTimeout(entry.timer);
      entry.reject(new NodeLinkFailure('TERMINAL_UNAVAILABLE', reason));
    }
    if (!child.killed) child.kill();
  };

  const enqueueWait = (timeoutReason: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = pending.findIndex((entry) => entry.timer === timer);
        if (idx >= 0) pending.splice(idx, 1);
        teardown(timeoutReason);
        reject(new NodeLinkFailure('TERMINAL_UNAVAILABLE', timeoutReason));
      }, CONTROL_COMMAND_TIMEOUT_MS);
      timer.unref();
      pending.push({ resolve, reject, timer });
    });

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, idx);
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line.startsWith('%begin ')) {
        inBlock = true;
        blockLines = [];
      } else if (line.startsWith('%end ') || line.startsWith('%error ')) {
        const ok = line.startsWith('%end ');
        const output = blockLines.join('\n').trim();
        inBlock = false;
        blockLines = [];
        const entry = pending.shift();
        if (entry) {
          clearTimeout(entry.timer);
          if (ok) entry.resolve(output);
          else entry.reject(new Error(output || line));
        }
      } else if (inBlock) {
        blockLines.push(line);
      }
    }
  });
  // Handle stdio stream errors (e.g. EPIPE when child exits mid-write) so the node daemon never crashes.
  child.stdin.on('error', (err) => teardown(`Tmux control stdin error: ${err.message}`));
  child.stdout.on('error', (err) => teardown(`Tmux control stdout error: ${err.message}`));
  child.stderr.on('error', (err) => {
    // Control-mode stderr is diagnostic only; log and tear down cleanly if the pipe errors.
    console.warn(`[tmux-control] stderr error: ${err.message}`);
  });
  child.once('error', (err) => teardown(`Tmux control error: ${err.message}`));
  child.once('exit', () => teardown('Tmux control channel exited.'));

  const initialAttach = enqueueWait('Tmux control channel attach timed out.');
  return {
    initialAttach,
    pipe: {
      send(line) {
        if (!alive || child.killed || child.stdin.destroyed || !child.stdin.writable) {
          return Promise.reject(
            new NodeLinkFailure('TERMINAL_UNAVAILABLE', 'Tmux control channel is unavailable.'),
          );
        }
        const reply = enqueueWait('Tmux control command timed out.');
        child.stdin.write(`${line}\n`, (err) => {
          if (err) teardown(`Tmux control stdin write failed: ${err.message}`);
        });
        return reply;
      },
      close: teardown,
    },
  };
}

function preAdmissionFallback(message: string): NodeLinkFailure {
  return new NodeLinkFailure('TERMINAL_FALLBACK', message, { admitted: false });
}

async function checkSeqAndPaneSafety(
  pipe: ControlPipe,
  paneId: string,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
): Promise<{ alreadyDelivered: boolean; option?: string }> {
  let option: string | undefined;
  if (seq) {
    option = terminalInputRecordOption(seq.stream);
    let prev = tracker.get(paneId, seq.stream);
    if (prev === undefined) {
      const recorded = parseTerminalInputRecord(
        await pipe.send(`show-options -pqv -t ${paneId} ${option}`),
      );
      if (recorded !== null) prev = tracker.remember(paneId, seq.stream, recorded);
    }
    if (prev !== undefined && prev >= seq.n) return { alreadyDelivered: true, option };
  }
  const flags = (
    await pipe.send(`display-message -p -t ${paneId} "#{pane_synchronized} #{pane_in_mode}"`)
  ).trim();
  const [syncFlag, inModeFlag] = flags.split(/\s+/u);
  if (syncFlag === '1') {
    throw preAdmissionFallback(
      'Window has synchronize-panes enabled; use buffer-backed tmux.send.',
    );
  }
  if (inModeFlag === '1') {
    await pipe.send(`send-keys -t ${paneId} -X cancel`);
  }
  return { alreadyDelivered: false, option };
}

async function deliverControlWrite(
  pipe: ControlPipe,
  paneId: string,
  payload: string,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
): Promise<boolean> {
  let check: { alreadyDelivered: boolean; option?: string };
  try {
    check = await checkSeqAndPaneSafety(pipe, paneId, tracker, seq);
  } catch (error) {
    if (error instanceof NodeLinkFailure && error.code === 'TERMINAL_FALLBACK') throw error;
    throw preAdmissionFallback(
      `Tmux control pre-check failed before admission: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (check.alreadyDelivered) return false;

  const hex = encodeHexBytes(payload);
  try {
    // One simple command per send guarantees a 1:1 %begin/%end confirmation for delivery.
    await pipe.send(`send-keys -H -t ${paneId} ${hex}`);
  } catch (error) {
    // Keys may already have reached tmux; never fall back to a second unconfirmed write.
    if (seq) tracker.invalidate(paneId, seq.stream);
    throw new NodeLinkFailure(
      'TERMINAL_WRITE_UNCERTAIN',
      `Terminal write did not confirm delivery: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (seq && check.option) {
    tracker.remember(paneId, seq.stream, seq.n);
    try {
      await pipe.send(
        `set-option -p -t ${paneId} ${check.option} "${formatTerminalInputRecord(seq.n, Date.now())}"`,
      );
    } catch (error) {
      // Keys are confirmed in the pane: failing here would only cause a duplicate resend.
      console.warn(
        `[tmux-control] typed but failed to persist receipt on ${paneId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return true;
}

export interface TmuxControlWriter {
  write(text: string, seq?: TerminalInputSequence, expectedPaneId?: string): Promise<boolean>;
  close(): void;
}

/**
 * Persistent `tmux -C attach-session -f no-output` input channel for a linked terminal attachment.
 * Delivers pane-pinned hex bytes (`send-keys -H -t %N`), falls back before admission when
 * `synchronize-panes` is enabled, cancels copy-mode, and shares durable `@farmslot_input_<stream>`
 * pane options and in-memory sequence state with `tmux.send` with zero per-keystroke spawns.
 */
export function createTmuxControlWriter(options: {
  binary: string;
  session: string;
  target: string;
  explicitPaneId?: string;
  env: Record<string, string>;
  tracker?: PaneInputSequenceTracker;
}): TmuxControlWriter {
  const tracker = options.tracker ?? createPaneInputSequenceTracker();
  let activePipe: ControlPipe | undefined;
  let readyPromise: Promise<{ pipe: ControlPipe; paneId: string }> | undefined;
  let boundPaneId: string | undefined = options.explicitPaneId;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const ensureReady = (): Promise<{ pipe: ControlPipe; paneId: string }> => {
    if (closed) {
      return Promise.reject(
        new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.', {
          admitted: false,
        }),
      );
    }
    if (!SAFE_TMUX_TARGET_RE.test(options.target)) {
      return Promise.reject(preAdmissionFallback('Target requires buffer-backed tmux.send.'));
    }
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      const { pipe, initialAttach } = openTmuxControlPipe(
        options.binary,
        options.session,
        options.env,
        () => {
          activePipe = undefined;
          readyPromise = undefined;
        },
      );
      activePipe = pipe;
      await initialAttach;
      if (!boundPaneId) {
        const resolved = (
          await pipe.send(`display-message -p -t "${options.target}" "#{pane_id}"`)
        ).trim();
        if (!/^%\d+$/u.test(resolved)) {
          throw preAdmissionFallback(`Could not resolve pinned pane for ${options.target}.`);
        }
        boundPaneId = resolved;
      }
      return { pipe, paneId: boundPaneId };
    })().catch((error) => {
      readyPromise = undefined;
      if (error instanceof NodeLinkFailure && error.code === 'TERMINAL_FALLBACK') throw error;
      throw preAdmissionFallback(
        `Tmux control attach failed before admission: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return readyPromise;
  };

  const writeOne = async (
    text: string,
    seq?: TerminalInputSequence,
    expectedPaneId?: string,
  ): Promise<boolean> => {
    if (closed) {
      throw new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.', {
        admitted: false,
      });
    }
    if (expectedPaneId && !/^%\d+$/u.test(expectedPaneId)) {
      throw preAdmissionFallback('Expected pane ID must be a %N pane.');
    }
    const payload = prepareLiteralTerminalPayload(text);
    if (!payload) return true;
    if (Buffer.byteLength(payload, 'utf8') > MAX_CONTROL_MODE_PAYLOAD_BYTES) {
      throw preAdmissionFallback('Large terminal paste uses buffer-backed tmux.send.');
    }
    const { pipe, paneId } = await ensureReady();
    if (expectedPaneId && expectedPaneId !== paneId) {
      throw preAdmissionFallback(
        `Pinned pane mismatch: expected ${expectedPaneId}, attached ${paneId}.`,
      );
    }
    return deliverControlWrite(pipe, paneId, payload, tracker, seq);
  };

  return {
    write(text, seq, expectedPaneId) {
      const next = queue.then(() => writeOne(text, seq, expectedPaneId));
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    close() {
      if (closed) return;
      closed = true;
      activePipe?.close('Terminal attachment closed.');
      activePipe = undefined;
      readyPromise = undefined;
    },
  };
}
