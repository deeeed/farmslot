// pty-stream.ts — Spawn node-pty with `tmux attach`, multicast data to subscribers

import { execFileSync, spawnSync } from 'node:child_process';

import * as pty from 'node-pty';

import type { NodeLinkLease, TerminalInputSequence } from '@farmslot/protocol';
import { ensureNodePtySpawnHelpersExecutable } from '@farmslot/protocol/node/node-pty-helper';

import {
  shellQuote,
  tmuxAttachCommandForTarget,
  tmuxVerifiedWorkerAttachArgs,
} from '../core/tmux.js';
import { type LinkedPty, openLinkedPty } from '../fleet/node-link-terminal.js';

export type PtyDataHandler = (data: string) => void;
export type PtyExitHandler = (key: string, exitCode: number) => void;

interface PtySession {
  ptyProcess: pty.IPty | LinkedPty;
  session: string;
  attachSession: string;
  linkedTarget?: {
    nodeId: string;
    session: string;
    target: string;
    workerPaneId?: string;
    assertCurrent?: () => void | Promise<void>;
  };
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
// secondary <terminal-view> mount) can reuse the live tmux client instead
// of paying to respawn it. Cancelled by subscribePty when it sees a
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

let tmuxTakesFeatures: boolean | undefined;

/**
 * The tmux client command for a local PTY. tmux brackets each screen update with DEC mode 2026 only
 * for a client that declares `sync`; without the brackets a viewer paints a full-screen repaint half
 * drawn. A tmux before 3.2 has no `-T` and refuses the probe. The node does the same for its PTYs.
 */
function localTmuxClient(): string[] {
  if (tmuxTakesFeatures === undefined) {
    const probe = spawnSync(tmuxPath, ['-T', 'sync', '-V'], { stdio: 'ignore', timeout: 2000 });
    // No exit status: tmux did not answer, so ask again at the next attach.
    if (probe.status !== null) tmuxTakesFeatures = probe.status === 0;
  }
  return tmuxTakesFeatures ? [tmuxPath, '-T', 'sync'] : [tmuxPath];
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
  nodeId?: string; // attach over this machine's node link; without it the PTY is local
  /** Pre-resolved remote tmux binary path for node-link attachments. */
  tmuxBinary?: string;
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
  // An attach checks its authority itself; joining a running PTY would not.
  if (ptySessions.has(key)) await opts?.assertCurrent?.();
  const running = ptySessions.get(key);
  // Input follows the transport of a new terminal, so a PTY on the other one makes room for it.
  if (running && running.linkedTarget?.nodeId !== opts?.nodeId) endPty(key, running);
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
  log('subscribe', key, `session=${session} cols=${cols} rows=${rows}`);
  return { joined };
}

/** Detaches a PTY and tells the viewers it still has that their terminal ended. */
function endPty(key: string, ps: PtySession): void {
  const watched = ps.handlers.size > 0;
  detachPty(key);
  if (watched) for (const exited of exitHandlers) exited(key, 0);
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
export function writeLinkedPty(
  key: string,
  expected: { nodeId: string; session: string; target: string; paneId?: string },
  data: string,
  seq?: TerminalInputSequence,
  onDispatched?: () => void,
): Promise<boolean> {
  const ps = ptySessions.get(key);
  const ptyProcess = ps?.ptyProcess;
  const attached = ps?.linkedTarget;
  if (!attached || !ptyProcess || !('writeSequenced' in ptyProcess) || !ptyProcess.writeSequenced)
    return Promise.resolve(false);
  const targetOk = attached.target === expected.target || attached.workerPaneId === expected.target;
  const paneOk =
    !expected.paneId || !attached.workerPaneId || attached.workerPaneId === expected.paneId;
  if (
    attached.nodeId !== expected.nodeId ||
    attached.session !== expected.session ||
    !targetOk ||
    !paneOk
  )
    return Promise.resolve(false);
  return ptyProcess.writeSequenced(data, seq, onDispatched);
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
/** Makes tmux repaint every viewer of a running PTY, which it does only for a new size. */
export async function redrawPty(key: string): Promise<void> {
  const ps = ptySessions.get(key);
  if (!ps) return;
  log('redraw', key, `cols=${ps.cols} rows=${ps.rows}`);
  try {
    await ps.ptyProcess.resize(Math.max(1, ps.cols - 1), ps.rows);
    await new Promise((resolve) => setTimeout(resolve, REDRAW_SIZE_STEP_MS));
  } finally {
    // Also after a failure, since the first step may have reached tmux. Viewers may have resized.
    if (ptySessions.get(key) === ps) await ps.ptyProcess.resize(ps.cols, ps.rows);
  }
}

export function hasPty(key: string, handler?: PtyDataHandler): boolean {
  const session = ptySessions.get(key);
  return session !== undefined && (handler === undefined || session.handlers.has(handler));
}

export function getLinkedPtyTarget(key: string) {
  const target = ptySessions.get(key)?.linkedTarget;
  return target ? { ...target } : undefined;
}

function localTmuxSessionExists(session: string): boolean {
  try {
    execFileSync(tmuxPath, ['has-session', '-t', session], { stdio: 'ignore' });
    return true;
  } catch (err) {
    // Either "no session yet" (the caller creates it) or a real tmux problem the operator must see.
    console.warn(
      `[pty] tmux session ${session} not found locally (will create): ${(err as Error).message}`,
    );
    return false;
  }
}

// Apply gateway defaults only after this module creates a session.
function applyCreatedTmuxOptions(session: string): void {
  try {
    for (const args of [
      ['set-option', '-s', 'escape-time', '10'],
      ['set-option', '-t', session, 'status-left-length', '30'],
    ])
      execFileSync(tmuxPath, args, { stdio: 'ignore' });
  } catch (err) {
    // The session works without this tuning.
    console.warn(
      `[pty] failed to apply created-session options session=${session}: ${(err as Error).message}`,
    );
  }
}

/** Recreate a tmux session on this machine. Remote sessions: `ensureLinkedTmuxSession`. */
export function reinitTmuxSession(session: string, repoDir?: string): boolean {
  try {
    if (localTmuxSessionExists(session)) {
      log('reinit', session, 'session already exists');
      return true;
    }
    const startDir = repoDir || process.env.HOME || '/tmp';
    execFileSync(tmuxPath, ['new-session', '-d', '-s', session, '-c', startDir]);
    applyCreatedTmuxOptions(session);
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
  const selectTarget =
    opts?.selectTarget && opts.selectTarget !== session ? opts.selectTarget : undefined;
  const attachSession = session;
  const client = localTmuxClient();
  let cmd = tmuxPath;
  let args = [...client.slice(1), 'attach-session', '-t', attachSession];
  if (selectTarget || opts?.workerPaneId) {
    const attachCommand = opts?.workerPaneId
      ? [...client, ...tmuxVerifiedWorkerAttachArgs(selectTarget ?? '', opts.workerPaneId)]
          .map(shellQuote)
          .join(' ')
      : tmuxAttachCommandForTarget(attachSession, selectTarget, client);
    cmd = 'zsh';
    args = ['-lc', `exec ${attachCommand}`];
  }
  log(
    'attach',
    key,
    `ptyId=${id} session=${attachSession} select=${selectTarget ?? '-'} cols=${c} rows=${r} tmux=${client.join(' ')}`,
  );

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
      ...(opts.tmuxBinary ? { tmuxBinary: opts.tmuxBinary } : {}),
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
      linkedTarget: {
        nodeId: opts.nodeId!,
        session,
        target: opts.selectTarget ?? session,
        ...(opts.workerPaneId ? { workerPaneId: opts.workerPaneId } : {}),
        assertCurrent,
      },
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
