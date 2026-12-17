import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import path from 'node:path';

import { NodeLinkFailure } from '@farmslot/protocol';

const CONTROL_COMMAND_TIMEOUT_MS = 4_000;
const IGNORED_ASYNC_PREFIXES = ['%output ', '%extended-output ', '%continue ', '%pause '];

/** Explicit tmux `%error` reply to a control-mode command (distinct from pipe close or timeout). */
export class TmuxControlCommandError extends Error {
  readonly isCommandError = true;

  constructor(message: string) {
    super(message);
    this.name = 'TmuxControlCommandError';
  }
}

export function isTmuxControlCommandError(error: unknown): error is TmuxControlCommandError {
  return error instanceof TmuxControlCommandError;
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

/** The window name in a `session:window[.pane]` target, or null for a bare session, id, or numeric index. */
export function requestedWindowName(target: string): string | null {
  if (/^[%@]\d+$/u.test(target)) return null;
  const separator = target.indexOf(':');
  if (separator <= 0 || separator === target.length - 1) return null;
  const rawWindow = target.slice(separator + 1).split('.', 1)[0] ?? '';
  const windowName = rawWindow.replace(/^=/, '');
  if (!windowName || /^\d+$/u.test(windowName)) return null;
  return windowName;
}

interface PendingControlReply {
  resolve(output: string): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ControlPipe {
  send(line: string): Promise<string>;
  sendBatch(lines: readonly string[]): Promise<string>[];
  isPaneModeClean(paneId: string): boolean;
  markPaneModeClean(paneId: string): void;
  invalidatePaneMode(paneId: string): void;
  getCachedTargetPane(target: string): string | undefined;
  setCachedTargetPane(target: string, paneId: string): void;
  invalidateTargetPane(): void;
  readonly paneModeEventsSupported: boolean | undefined;
  setTmuxVersion(version: string): void;
  close(reason: string): void;
}

/** tmux 3.2+ emits `%pane-mode-changed %N` asynchronously whenever any pane enters or exits a mode. */
export function supportsPaneModeChangedEvents(version: string): boolean {
  const trimmed = version.trim();
  if (!trimmed) return false;
  if (/(?:^|\b)(?:master|next-\d+)/iu.test(trimmed)) return true;
  const match = /(?:^|\s)(\d+)\.(\d+)/u.exec(trimmed);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 2);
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

function attachControlStdoutParser(
  child: ChildProcessWithoutNullStreams,
  pending: PendingControlReply[],
  onPaneModeChanged: (paneId: string) => void,
  onTopologyChanged: () => void,
): void {
  let stdoutBuffer = '';
  let inBlock = false;
  let blockLines: string[] = [];

  const handleAsyncLine = (line: string) => {
    if (line.startsWith('%pane-mode-changed ')) {
      onPaneModeChanged(line.slice('%pane-mode-changed '.length).trim());
      return;
    }
    if (line.startsWith('%') && !IGNORED_ASYNC_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      // Any window/pane/layout/session notification may change non-explicit target resolution.
      onTopologyChanged();
    }
  };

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
          else entry.reject(new TmuxControlCommandError(output || line));
        }
      } else if (inBlock) {
        blockLines.push(line);
      } else {
        handleAsyncLine(line);
      }
    }
  });
}

function rejectPendingReplies(
  pending: PendingControlReply[],
  reason: string,
  detail: string,
): void {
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
}

export function openTmuxControlPipe(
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
  let stderrBuffer = '';
  let alive = true;
  let paneModeEventsSupported: boolean | undefined;
  const cleanModePanes = new Set<string>();
  let cachedTargetPane: { target: string; paneId: string } | undefined;
  const pending: PendingControlReply[] = [];

  const teardown = (reason: string) => {
    if (!alive) return;
    alive = false;
    paneModeEventsSupported = undefined;
    cleanModePanes.clear();
    cachedTargetPane = undefined;
    onReset();
    rejectPendingReplies(pending, reason, stderrBuffer.trim());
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

  attachControlStdoutParser(
    child,
    pending,
    (paneId) => {
      if (paneId) cleanModePanes.delete(paneId);
      else cleanModePanes.clear();
    },
    () => {
      cachedTargetPane = undefined;
    },
  );
  child.stdin.on('error', (err) => teardown(`Tmux control stdin error: ${err.message}`));
  child.stdout.on('error', (err) => teardown(`Tmux control stdout error: ${err.message}`));
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrBuffer.length < 512) stderrBuffer += chunk.toString('utf8');
  });
  child.stderr.on('error', (err) => {
    console.warn(`[tmux-control] stderr error: ${err.message}`);
  });
  child.once('error', (err) => teardown(`Tmux control error: ${err.message}`));
  child.once('exit', () => teardown('Tmux control channel exited.'));

  const sendBatch = (lines: readonly string[]): Promise<string>[] => {
    if (lines.length === 0) return [];
    if (!alive || child.killed || child.stdin.destroyed || !child.stdin.writable) {
      return lines.map(() =>
        Promise.reject(
          new NodeLinkFailure('TERMINAL_UNAVAILABLE', 'Tmux control channel is unavailable.'),
        ),
      );
    }
    const replies = lines.map(() => enqueueWait('Tmux control command timed out.'));
    child.stdin.write(`${lines.join('\n')}\n`, (err) => {
      if (err) teardown(`Tmux control stdin write failed: ${err.message}`);
    });
    return replies;
  };

  const initialAttach = enqueueWait('Tmux control channel attach timed out.');
  return {
    initialAttach,
    pipe: {
      send: (line) => sendBatch([line])[0]!,
      sendBatch,
      isPaneModeClean: (paneId) => paneModeEventsSupported === true && cleanModePanes.has(paneId),
      markPaneModeClean: (paneId) => {
        if (paneModeEventsSupported === true) cleanModePanes.add(paneId);
      },
      invalidatePaneMode: (paneId) => {
        cleanModePanes.delete(paneId);
      },
      getCachedTargetPane: (target) =>
        cachedTargetPane?.target === target ? cachedTargetPane.paneId : undefined,
      setCachedTargetPane: (target, paneId) => {
        cachedTargetPane = { target, paneId };
      },
      invalidateTargetPane: () => {
        cachedTargetPane = undefined;
      },
      get paneModeEventsSupported() {
        return paneModeEventsSupported;
      },
      setTmuxVersion: (version) => {
        paneModeEventsSupported = supportsPaneModeChangedEvents(version);
        if (!paneModeEventsSupported) cleanModePanes.clear();
      },
      close: teardown,
    },
  };
}
