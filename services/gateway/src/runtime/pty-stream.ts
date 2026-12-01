// pty-stream.ts — Spawn node-pty with `tmux attach`, multicast data to subscribers

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import * as pty from 'node-pty';

import type { NodeLinkLease } from '@farmslot/protocol';
import { ensureNodePtySpawnHelpersExecutable } from '@farmslot/protocol/node/node-pty-helper';

import { SSH_CONNECT_OPTIONS, SSH_INTERACTIVE_CONNECT_OPTIONS } from '../core/ssh-options.js';
import {
  shellQuote,
  tmuxAttachCommandForTarget,
  tmuxVerifiedWorkerAttachArgs,
} from '../core/tmux.js';
import { type LinkedPty, openLinkedPty } from '../fleet/node-link-terminal.js';

const execFileAsync = promisify(execFile);

export type PtyDataHandler = (data: string) => void;
export type PtyExitHandler = (key: string, exitCode: number) => void;

interface PtySession {
  ptyProcess: pty.IPty | LinkedPty;
  session: string;
  attachSession: string;
  handlers: Set<PtyDataHandler>;
  id: number; // monotonic ID for debug tracing
  /** The size the viewers asked for; a redraw returns the PTY to it. */
  cols: number;
  rows: number;
}

const ptySessions = new Map<string, PtySession>();
const exitHandlers = new Set<PtyExitHandler>();
let nextPtyId = 0;

// Pending detaches — defer SIGHUP so a quick resubscribe (HMR, prop change,
// secondary <terminal-view> mount) can reuse the live ssh+tmux client instead
// of paying ~1-2s to respawn it. Cancelled by subscribePty when it sees a
// session still in the map.
const PTY_DETACH_LINGER_MS = 8000;
const pendingDetaches = new Map<string, NodeJS.Timeout>();

ensureNodePtySpawnHelpersExecutable(import.meta.url);

// Resolve tmux absolute path once at load time
let tmuxPath = 'tmux';
try {
  tmuxPath = execFileSync('which', ['tmux'], { encoding: 'utf-8' }).trim();
} catch (err) {
  // `tmux` may still be available through the shell even when `which` fails in
  // the gateway environment, so keep the bare command name as the fallback.
  console.warn(
    `[pty] failed to resolve tmux path with which; using PATH fallback: ${(err as Error).message}`,
  );
}

// Apply gateway defaults only after this module creates a session.
async function applyCreatedTmuxOptions(session: string, sshTarget?: string): Promise<void> {
  try {
    if (sshTarget) {
      await runRemoteShell(
        sshTarget,
        [
          'tmux set-option -s escape-time 10 >/dev/null 2>&1',
          `tmux set-option -t ${shellQuote(session)} status-left-length 30 >/dev/null 2>&1`,
        ].join('; '),
      );
      return;
    }
    execFileSync(tmuxPath, ['set-option', '-s', 'escape-time', '10'], { stdio: 'ignore' });
    execFileSync(tmuxPath, ['set-option', '-t', session, 'status-left-length', '30'], {
      stdio: 'ignore',
    });
  } catch (err) {
    console.warn(
      `[pty] failed to apply created-session options session=${session}: ${(err as Error).message}`,
    );
  }
}

async function runRemoteShell(sshTarget: string, script: string): Promise<void> {
  // execFile (async) instead of execFileSync to avoid blocking the gateway
  // event loop on every PTY attach/reinit (each subscribe round-trips at least
  // two SSH invocations to the slot).
  await execFileAsync('ssh', [...SSH_CONNECT_OPTIONS, sshTarget, `zsh -lc ${shellQuote(script)}`]);
}

async function remoteSessionExists(sshTarget: string, session: string): Promise<boolean> {
  try {
    await runRemoteShell(sshTarget, `tmux has-session -t ${shellQuote(session)} 2>/dev/null`);
    return true;
  } catch (err) {
    // Logged unconditionally so an unexpected SSH/tmux failure surfaces in
    // operator logs instead of being hidden behind a debug gate. The caller
    // creates the session on `false`, so the warning is the only signal that
    // distinguishes "no session yet" from "ssh broken / wrong host".
    const stderr = (err as { stderr?: string | Buffer }).stderr?.toString().trim();
    const detail = stderr || (err as Error).message;
    console.warn(
      `[pty] tmux session ${session} not found on ${sshTarget} (will create): ${detail}`,
    );
    return false;
  }
}

function localTmuxSessionExists(session: string): boolean {
  try {
    execFileSync(tmuxPath, ['has-session', '-t', session], { stdio: 'ignore' });
    return true;
  } catch (err) {
    // Logged unconditionally — failures here surface either "no session yet"
    // (caller creates it) or a real tmux/exec problem (operator needs to see
    // it). Hiding behind a debug gate masks the second case.
    console.warn(
      `[pty] tmux session ${session} not found locally (will create): ${(err as Error).message}`,
    );
    return false;
  }
}

function log(action: string, key: string, detail?: string) {
  const parts = [`[pty] ${action} key=${key}`];
  if (detail) parts.push(detail);
  const ps = ptySessions.get(key);
  if (ps) parts.push(`ptyId=${ps.id} handlers=${ps.handlers.size} pid=${ps.ptyProcess.pid}`);
  console.log(parts.join(' '));
}

export function onPtyExit(handler: PtyExitHandler): () => void {
  exitHandlers.add(handler);
  return () => {
    exitHandlers.delete(handler);
  };
}

/** Test-only: how many PTY-exit handlers are registered (guards against duplicate init). */
export function ptyExitHandlerCountForTests(): number {
  if (process.env.NODE_TEST_CONTEXT !== '1') {
    throw new Error('ptyExitHandlerCountForTests is only available during tests');
  }
  return exitHandlers.size;
}

export interface PtyAttachOptions {
  /** A detached worker client no longer proves which pane it is displaying. */
  workerPaneId?: string;
  assertCurrent?: () => void | Promise<void>;
  lease?: NodeLinkLease;
  nodeId?: string; // configured node-link pilot, including the gateway machine
  sshTarget?: string; // e.g. "deeeed@mini.local" — if set, PTY goes through SSH
  selectTarget?: string; // optional window/pane target to activate after attaching to the session
}

function reusablePty(
  key: string,
  session: string,
  opts?: PtyAttachOptions,
): PtySession | undefined {
  const ps = ptySessions.get(key);
  const lingering = pendingDetaches.get(key);
  if (lingering && opts?.workerPaneId) {
    clearTimeout(lingering);
    pendingDetaches.delete(key);
    detachPty(key);
    return undefined;
  }
  if (ps && opts?.workerPaneId && ps.session !== session)
    throw new Error('PTY is attached to a different worker session');
  if (lingering) {
    clearTimeout(lingering);
    pendingDetaches.delete(key);
    log('linger-cancel', key, 'reusing live pty');
  }
  return ps;
}

export async function subscribePty(
  key: string,
  session: string,
  handler: PtyDataHandler,
  cols?: number,
  rows?: number,
  opts?: PtyAttachOptions,
): Promise<{ joined: boolean }> {
  let ps = reusablePty(key, session, opts);
  // tmux does not redraw for a viewer joining a running PTY; the caller asks for one (redrawPty).
  const joined = ps !== undefined;
  if (!ps) {
    if (opts?.nodeId) {
      const linkedJoined = await attachLinkedPty(
        key,
        session,
        handler,
        cols ?? 120,
        rows ?? 40,
        opts,
      );
      return { joined: opts.workerPaneId ? linkedJoined : joined };
    }
    ps = attachPty(key, session, cols, rows, opts);
  }
  ps.handlers.add(handler);
  log(
    'subscribe',
    key,
    `session=${session} cols=${cols} rows=${rows} ssh=${opts?.sshTarget || 'local'}`,
  );
  return { joined };
}

export function unsubscribePty(key: string, handler: PtyDataHandler): void {
  const ps = ptySessions.get(key);
  if (!ps) {
    log('unsubscribe-noop', key, 'no pty session in map');
    return;
  }
  ps.handlers.delete(handler);
  log('unsubscribe', key);
  if (ps.handlers.size === 0) {
    scheduleDetach(key);
  }
}

export function unsubscribeAllPty(handler: PtyDataHandler): void {
  for (const [key, ps] of ptySessions) {
    ps.handlers.delete(handler);
    if (ps.handlers.size === 0) {
      scheduleDetach(key);
    }
  }
}

function scheduleDetach(key: string): void {
  const existing = pendingDetaches.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingDetaches.delete(key);
    const ps = ptySessions.get(key);
    if (!ps || ps.handlers.size > 0) return;
    log('linger-expired', key, 'detaching');
    detachPty(key);
  }, PTY_DETACH_LINGER_MS);
  if (typeof timer.unref === 'function') timer.unref();
  pendingDetaches.set(key, timer);
  log('linger-scheduled', key, `ms=${PTY_DETACH_LINGER_MS}`);
}

export function writePty(key: string, data: string): void {
  const ps = ptySessions.get(key);
  if (!ps) throw new Error(`No PTY session for key ${key}`);
  ps.ptyProcess.write(data);
}

export function resizePty(key: string, cols: number, rows: number): void | Promise<void> {
  const ps = ptySessions.get(key);
  if (!ps) return;
  log('resize', key, `cols=${cols} rows=${rows}`);
  ps.cols = cols;
  ps.rows = rows;
  return ps.ptyProcess.resize(cols, rows);
}

/** Time for tmux to handle one size change before the next, so the two do not cancel out. */
const REDRAW_SIZE_STEP_MS = 60;
/**
 * Makes tmux repaint every viewer of a running PTY, with its own cursor and screen state. tmux
 * redraws a client only when it attaches or its size changes, so a viewer joining a running PTY
 * would otherwise see nothing until the next output. The PTY steps one column narrower and back.
 */
export async function redrawPty(key: string): Promise<void> {
  const ps = ptySessions.get(key);
  if (!ps) return;
  log('redraw', key, `cols=${ps.cols} rows=${ps.rows}`);
  await ps.ptyProcess.resize(Math.max(1, ps.cols - 1), ps.rows);
  await new Promise((resolve) => setTimeout(resolve, REDRAW_SIZE_STEP_MS));
  // A viewer may have resized meanwhile; the PTY returns to the size last asked for.
  if (ptySessions.get(key) === ps) await ps.ptyProcess.resize(ps.cols, ps.rows);
}

export function hasPty(key: string, handler?: PtyDataHandler): boolean {
  const session = ptySessions.get(key);
  return session !== undefined && (handler === undefined || session.handlers.has(handler));
}

// Recreate a tmux session for a slot and return true if successful.
// Async: SSH round-trips run via execFile (non-blocking) so the gateway event
// loop is not stalled per subscribe.
export async function reinitTmuxSession(
  session: string,
  repoDir?: string,
  sshTarget?: string,
): Promise<boolean> {
  try {
    if (sshTarget) {
      if (await remoteSessionExists(sshTarget, session)) {
        log('reinit', session, `session already exists (remote ${sshTarget})`);
        return true;
      }

      const startDir = repoDir || '/tmp';
      await runRemoteShell(
        sshTarget,
        `tmux new-session -d -s ${shellQuote(session)} -c ${shellQuote(startDir)}`,
      );
      await applyCreatedTmuxOptions(session, sshTarget);
      log('reinit', session, `created new session on ${sshTarget} startDir=${startDir}`);
      return true;
    }

    // Local
    if (localTmuxSessionExists(session)) {
      log('reinit', session, 'session already exists');
      return true;
    }

    const startDir = repoDir || process.env.HOME || '/tmp';
    execFileSync(tmuxPath, ['new-session', '-d', '-s', session, '-c', startDir]);
    await applyCreatedTmuxOptions(session);
    log('reinit', session, `created new session startDir=${startDir}`);
    return true;
  } catch (err) {
    console.error(`[pty] reinit failed session=${session}:`, err);
    return false;
  }
}

function attachPty(
  key: string,
  session: string,
  cols?: number,
  rows?: number,
  opts?: PtyAttachOptions,
): PtySession {
  const id = ++nextPtyId;
  const c = cols || 120;
  const r = rows || 40;
  const sshTarget = opts?.sshTarget;
  const selectTarget =
    opts?.selectTarget && opts.selectTarget !== session ? opts.selectTarget : undefined;
  const attachSession = session;
  const attachCommand = (binary?: string) =>
    opts?.workerPaneId
      ? [binary ?? 'tmux', ...tmuxVerifiedWorkerAttachArgs(selectTarget ?? '', opts.workerPaneId)]
          .map(shellQuote)
          .join(' ')
      : tmuxAttachCommandForTarget(attachSession, selectTarget, binary);

  // Local: spawn tmux attach directly
  // Remote: spawn ssh -t <host> tmux attach — full PTY through SSH tunnel
  let cmd: string;
  let args: string[];
  if (sshTarget) {
    cmd = 'ssh';
    const remoteScript = `exec ${attachCommand()}`;
    args = [
      '-t',
      ...SSH_INTERACTIVE_CONNECT_OPTIONS,
      sshTarget,
      `zsh -lc ${shellQuote(remoteScript)}`,
    ];
    log(
      'attach',
      key,
      `ptyId=${id} session=${attachSession} select=${selectTarget ?? '-'} cols=${c} rows=${r} ssh=${sshTarget}`,
    );
  } else {
    if (selectTarget || opts?.workerPaneId) {
      cmd = 'zsh';
      args = ['-lc', `exec ${attachCommand(tmuxPath)}`];
    } else {
      cmd = tmuxPath;
      args = ['attach-session', '-t', attachSession];
    }
    log(
      'attach',
      key,
      `ptyId=${id} session=${attachSession} select=${selectTarget ?? '-'} cols=${c} rows=${r} tmux=${tmuxPath}`,
    );
  }

  // Spawn 1 col narrower — the browser's first resize will set the real size,
  // which forces tmux to do a full redraw. Without this size difference, tmux
  // skips the redraw on same-size SIGWINCH and the terminal stays blank.
  const ptyProcess = pty.spawn(cmd, args, {
    name: 'xterm-256color',
    cols: Math.max(1, c - 1),
    rows: r,
    env: process.env as Record<string, string>,
  });

  const ps: PtySession = {
    ptyProcess,
    session,
    attachSession,
    handlers: new Set(),
    id,
    cols: Math.max(1, c - 1),
    rows: r,
  };

  ptyProcess.onData((data: string) => {
    for (const handler of ps.handlers) {
      try {
        handler(data);
      } catch (err) {
        console.warn(`[pty] subscriber handler failed key=${key}: ${(err as Error).message}`);
      }
    }
  });

  ptyProcess.onExit(({ exitCode }) => {
    // Only clean up map entry if we're still the active PTY for this slot.
    // A newer PTY may have replaced us in the map already.
    const current = ptySessions.get(key);
    if (current === ps) {
      ptySessions.delete(key);
      console.log(`[pty] exit key=${key} ptyId=${id} code=${exitCode} (removed from map)`);
      // Notify all exit handlers
      for (const handler of exitHandlers) {
        try {
          handler(key, exitCode);
        } catch (err) {
          console.warn(`[pty] exit handler failed key=${key}: ${(err as Error).message}`);
        }
      }
    } else {
      console.log(
        `[pty] exit key=${key} ptyId=${id} code=${exitCode} (stale, map has ptyId=${current?.id ?? 'none'})`,
      );
    }
  });

  ptySessions.set(key, ps);
  return ps;
}

function detachPty(key: string): void {
  const ps = ptySessions.get(key);
  if (!ps) return;
  log('detach', key);
  ptySessions.delete(key);
  // Clear handlers so the dying PTY doesn't send data while SIGHUP propagates
  ps.handlers.clear();
  // SIGHUP cleanly detaches the tmux client
  try {
    if (ps.ptyProcess.pid === 0) ps.ptyProcess.kill();
    else process.kill(ps.ptyProcess.pid, 'SIGHUP');
  } catch (err) {
    console.warn(`[pty] failed to signal pty key=${key}: ${(err as Error).message}`);
  }
}

const pendingLinkedPtys = new Map<string, Promise<void>>();

async function attachLinkedPty(
  key: string,
  session: string,
  handler: PtyDataHandler,
  cols: number,
  rows: number,
  opts: PtyAttachOptions,
): Promise<boolean> {
  const assertCurrent = opts.assertCurrent;
  if (!assertCurrent)
    throw new Error('Node terminal attachment requires its domain authority fence');
  await assertCurrent();
  if (opts.workerPaneId) {
    // Recheck the shared attach after each await. Only one waiter may start
    // a replacement if the previous worker PTY is already detached.
    for (let pending = pendingLinkedPtys.get(key); pending; pending = pendingLinkedPtys.get(key)) {
      await pending;
    }
    const current = reusablePty(key, session, opts);
    if (current) {
      current.handlers.add(handler);
      return true;
    }
  } else {
    const previous = pendingLinkedPtys.get(key);
    if (previous) {
      await previous;
      const current = ptySessions.get(key);
      if (!current) throw new Error('Node terminal attachment closed before subscription');
      current.handlers.add(handler);
      return true;
    }
  }
  const handlers = new Set([handler]);
  const attach = async () => {
    let closed = false;
    const ptyProcess = await openLinkedPty({
      nodeId: opts.nodeId!,
      resourceId: `terminal:${key}`,
      session,
      selectTarget: opts.selectTarget,
      ...(opts.workerPaneId ? { workerPaneId: opts.workerPaneId } : {}),
      cols,
      rows,
      assertCurrent,
      lease: opts.lease,
      onData: (data) => {
        for (const subscriber of handlers) subscriber(data);
      },
      onExit: (code) => {
        closed = true;
        if (ptySessions.get(key)?.handlers === handlers) {
          ptySessions.delete(key);
          for (const exited of exitHandlers) exited(key, code);
        }
      },
    });
    if (closed) throw new Error('Node terminal attachment exited before subscription');
    ptySessions.set(key, {
      ptyProcess,
      session,
      attachSession: session,
      handlers,
      id: ++nextPtyId,
      cols,
      rows,
    });
  };
  const pending = attach();
  pendingLinkedPtys.set(key, pending);
  try {
    await pending;
  } finally {
    if (pendingLinkedPtys.get(key) === pending) pendingLinkedPtys.delete(key);
  }
  return false;
}
