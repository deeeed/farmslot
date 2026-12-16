import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  formatTerminalInputRecord,
  NodeLinkFailure,
  parseTerminalInputRecord,
  staleTerminalInputRecords,
  terminalInputRecordOption,
  type TerminalInputSequence,
} from '@farmslot/protocol';

import { pasteBufferUnescaped, prepareLiteralTerminalPayload } from '../commands/terminal-input.js';
import {
  createPaneInputSequenceTracker,
  type PaneInputSequenceTracker,
} from '../commands/terminal-input-tracker.js';

export const MAX_CONTROL_MODE_PAYLOAD_BYTES = 1024;
const CONTROL_COMMAND_TIMEOUT_MS = 4_000;
const SAFE_TMUX_TARGET_RE = /^[A-Za-z0-9_.:=%-]+$/u;
type PasteFlagSupport = Parameters<typeof pasteBufferUnescaped>[0];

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

function encodeTmuxOctalString(text: string): string {
  return [...Buffer.from(text, 'utf8')].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');
}

interface ControlPipe {
  send(line: string): Promise<string>;
  close(reason: string): void;
}

function buildControlPipeSpawn(session: string, baseEnv: Record<string, string>) {
  const env = { ...baseEnv };
  // Preserve any inherited non-default TMUX server socket via `-S <socket>` so
  // control-mode writes target the exact same tmux server as the attached PTY and tmux.send.
  const inheritedSocket = typeof env.TMUX === 'string' ? env.TMUX.split(',')[0]?.trim() : '';
  delete env.TMUX;
  const socketArgs = inheritedSocket ? ['-S', inheritedSocket] : [];
  return {
    env,
    args: [...socketArgs, '-C', 'attach-session', '-f', 'no-output', '-t', `=${session}`],
  };
}

function openTmuxControlPipe(
  binary: string,
  session: string,
  baseEnv: Record<string, string>,
  onReset: () => void,
): { pipe: ControlPipe; initialAttach: Promise<string> } {
  const { args, env } = buildControlPipeSpawn(session, baseEnv);
  const child: ChildProcessWithoutNullStreams = spawn(binary, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let inBlock = false;
  let blockLines: string[] = [];
  let alive = true;
  const pending: PendingControlReply[] = [];

  const teardown = (reason: string) => {
    if (!alive) return;
    alive = false;
    onReset();
    const detail = stderrBuffer.trim();
    const unsupportedFlags = /unknown flag|invalid option|usage:\s*attach-session/iu.test(
      `${reason}\n${detail}`,
    );
    const code = unsupportedFlags ? 'UNSUPPORTED_OPERATION' : 'TERMINAL_UNAVAILABLE';
    const message = detail ? `${reason} (${detail})` : reason;
    while (pending.length > 0) {
      const entry = pending.shift()!;
      clearTimeout(entry.timer);
      entry.reject(
        new NodeLinkFailure(code, message, unsupportedFlags ? { admitted: false } : undefined),
      );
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
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrBuffer.length < 512) stderrBuffer += chunk.toString('utf8');
  });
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
  target: string,
  paneId: string,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
): Promise<{ alreadyDelivered: boolean; hadStreamOnPane: boolean; option?: string }> {
  let option: string | undefined;
  let hadStreamOnPane = false;
  if (seq) {
    option = terminalInputRecordOption(seq.stream);
    let prev = tracker.get(paneId, seq.stream);
    hadStreamOnPane = prev !== undefined;
    if (prev === undefined) {
      const recorded = parseTerminalInputRecord(
        await pipe.send(`show-options -pqv -t ${paneId} ${option}`),
      );
      if (recorded !== null) prev = tracker.remember(target, paneId, seq.stream, recorded);
    }
    if (prev !== undefined && prev >= seq.n) {
      tracker.remember(target, paneId, seq.stream, prev);
      return { alreadyDelivered: true, hadStreamOnPane, option };
    }
  }
  const inModeFlag = (await pipe.send(`display-message -p -t ${paneId} "#{pane_in_mode}"`)).trim();
  if (inModeFlag === '1') {
    await pipe.send(`send-keys -t ${paneId} -X cancel`);
  }
  return { alreadyDelivered: false, hadStreamOnPane, option };
}

async function recordControlReceiptAndMaybeGc(
  pipe: ControlPipe,
  paneId: string,
  option: string,
  seqN: number,
  hadStreamOnPane: boolean,
  tracker: PaneInputSequenceTracker,
): Promise<void> {
  const recordedAt = Date.now();
  try {
    await pipe.send(
      `set-option -p -t ${paneId} ${option} "${formatTerminalInputRecord(seqN, recordedAt)}"`,
    );
    if (tracker.shouldGc(paneId, recordedAt, hadStreamOnPane)) {
      const stale = staleTerminalInputRecords(await pipe.send(`show-options -p -t ${paneId}`));
      for (const name of stale) {
        await pipe.send(`set-option -p -u -t ${paneId} ${name}`);
      }
    }
  } catch (error) {
    // Keys are confirmed in the pane: failing here would only cause a duplicate resend.
    console.warn(
      `[tmux-control] typed but failed to persist receipt on ${paneId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function resolveControlTargetPane(
  pipe: ControlPipe,
  target: string,
  explicitPaneId: string | undefined,
  tracker: PaneInputSequenceTracker,
  seq?: TerminalInputSequence,
  expectedPaneId?: string,
): Promise<string> {
  const binding = seq ? tracker.getBinding(target, seq.stream) : undefined;
  if (explicitPaneId) {
    if (binding && binding.paneId !== explicitPaneId) {
      throw new Error(`Terminal target pane changed from ${binding.paneId} to ${explicitPaneId}`);
    }
    if (expectedPaneId && expectedPaneId !== explicitPaneId) {
      throw preAdmissionFallback(
        `Pinned pane mismatch: expected ${expectedPaneId}, attached ${explicitPaneId}.`,
      );
    }
    return explicitPaneId;
  }
  const resolved = (
    await pipe.send(`display-message -p -t "${target}" "#{pane_id}"`).catch((error) => {
      throw preAdmissionFallback(
        `Could not resolve pane for ${target}: ${error instanceof Error ? error.message : String(error)}`,
      );
    })
  ).trim();
  if (!/^%\d+$/u.test(resolved)) {
    throw preAdmissionFallback(`Could not resolve pinned pane for ${target}.`);
  }
  if (binding && binding.paneId !== resolved) {
    throw new Error(`Terminal target pane changed from ${binding.paneId} to ${resolved}`);
  }
  if (expectedPaneId && expectedPaneId !== resolved) {
    throw preAdmissionFallback(
      `Pinned pane mismatch: expected ${expectedPaneId}, resolved ${resolved}.`,
    );
  }
  return resolved;
}

async function deliverControlWrite(
  pipe: ControlPipe,
  target: string,
  paneId: string,
  payload: string,
  tracker: PaneInputSequenceTracker,
  pasteSupport: PasteFlagSupport,
  seq?: TerminalInputSequence,
): Promise<boolean> {
  let check: { alreadyDelivered: boolean; hadStreamOnPane: boolean; option?: string };
  try {
    check = await checkSeqAndPaneSafety(pipe, target, paneId, tracker, seq);
  } catch (error) {
    if (error instanceof NodeLinkFailure && error.code === 'TERMINAL_FALLBACK') throw error;
    throw preAdmissionFallback(
      `Tmux control pre-check failed before admission: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (check.alreadyDelivered) return false;
  if (payload.includes('\0')) {
    throw preAdmissionFallback('NUL byte payload uses buffer-backed tmux.send.');
  }

  const bufferName = `fs-ctl-${randomUUID().slice(0, 12)}`;
  try {
    await pipe.send(`set-buffer -b ${bufferName} "${encodeTmuxOctalString(payload)}"`);
  } catch (error) {
    throw preAdmissionFallback(
      `Tmux control set-buffer failed before admission: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    // `paste-buffer -d -r -t %N` delivers only to the addressed pane even with synchronize-panes on.
    await pasteBufferUnescaped(pasteSupport, (flags) =>
      pipe.send(`paste-buffer ${flags.join(' ')} -b ${bufferName} -t ${paneId}`),
    );
  } catch (error) {
    // Best-effort buffer cleanup after an uncertain paste; original error is rethrown below.
    void pipe.send(`delete-buffer -b ${bufferName}`).catch((cleanupError: unknown) => {
      console.warn(`[tmux-control] delete-buffer cleanup failed: ${String(cleanupError)}`);
    });
    if (seq) tracker.invalidate(paneId, seq.stream);
    throw new NodeLinkFailure(
      'TERMINAL_WRITE_UNCERTAIN',
      `Terminal write did not confirm delivery: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (seq && check.option) {
    tracker.remember(target, paneId, seq.stream, seq.n);
    await recordControlReceiptAndMaybeGc(
      pipe,
      paneId,
      check.option,
      seq.n,
      check.hadStreamOnPane,
      tracker,
    );
  }
  return true;
}

export interface TmuxControlWriter {
  write(text: string, seq?: TerminalInputSequence, expectedPaneId?: string): Promise<boolean>;
  close(): void;
}

/**
 * Persistent `tmux -C attach-session -f no-output` input channel for a linked terminal attachment.
 * Pastes raw bytes into the pinned pane (`paste-buffer -d -r -S -t %N`), cancels copy-mode, and
 * shares durable `@farmslot_input_<stream>` receipts, pane bindings, and GC with `tmux.send`.
 */
export function createTmuxControlWriter(options: {
  binary: string;
  session: string;
  target: string;
  explicitPaneId?: string;
  env: Record<string, string>;
  tracker?: PaneInputSequenceTracker;
  pasteSupport?: PasteFlagSupport;
}): TmuxControlWriter {
  const tracker = options.tracker ?? createPaneInputSequenceTracker();
  const pasteSupport = options.pasteSupport ?? { checkedAt: 0 };
  let activePipe: ControlPipe | undefined;
  let readyPromise: Promise<ControlPipe> | undefined;
  let closed = false;
  let controlModeUnsupported = false;
  let queue: Promise<unknown> = Promise.resolve();

  const ensurePipe = (): Promise<ControlPipe> => {
    if (closed) {
      return Promise.reject(
        new NodeLinkFailure('TERMINAL_CLOSED', 'Terminal attachment is closed.', {
          admitted: false,
        }),
      );
    }
    if (controlModeUnsupported) {
      return Promise.reject(
        new NodeLinkFailure(
          'UNSUPPORTED_OPERATION',
          'tmux does not support control-mode no-output attach.',
          { admitted: false },
        ),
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
      return pipe;
    })().catch((error) => {
      readyPromise = undefined;
      if (error instanceof NodeLinkFailure && error.code === 'UNSUPPORTED_OPERATION') {
        controlModeUnsupported = true;
        throw error;
      }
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
    if (seq) {
      const binding = tracker.getBinding(options.target, seq.stream);
      if (binding && binding.lastSeq >= seq.n) return false;
    }
    const payload = prepareLiteralTerminalPayload(text);
    if (!payload) return true;
    if (Buffer.byteLength(payload, 'utf8') > MAX_CONTROL_MODE_PAYLOAD_BYTES) {
      throw preAdmissionFallback('Large terminal paste uses buffer-backed tmux.send.');
    }
    const pipe = await ensurePipe();
    const paneId = await resolveControlTargetPane(
      pipe,
      options.target,
      options.explicitPaneId,
      tracker,
      seq,
      expectedPaneId,
    );
    return deliverControlWrite(pipe, options.target, paneId, payload, tracker, pasteSupport, seq);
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
