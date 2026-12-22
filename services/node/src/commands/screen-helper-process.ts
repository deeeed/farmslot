// screen-helper-process.ts — the shared capture-helper process: spawn, v2 `hello`
// negotiation with v1 fallback, and confirmed retirement (SIGTERM → SIGKILL → exit).

import { helperSpawnArgs, parseHelperEvent } from './screen-helper-v2.js';
import { resolvedCaptureHelperPath, screenTiming, spawnProcess } from './screen-hooks.js';
import type { CaptureChildProcess, MachineCapture } from './screen-types.js';

export interface HelperProcessHandlers {
  onStdout(mc: MachineCapture, chunk: Buffer): void;
  /** stderr lines after negotiation finished. */
  onStderrLine(mc: MachineCapture, line: string): void;
  /** Protocol negotiated (v2 `hello` or v1 fallback): queued adds may be sent. */
  onReady(mc: MachineCapture): void;
  /** The owner's helper died or failed; the owner disposes its sessions. */
  onDead(mc: MachineCapture, detail: string, error?: Error): void;
}

const retiringCaptures = new Set<MachineCapture>();

function log(action: string, detail: string): void {
  console.log(`[screen] ${action} slot=machine ${detail}`);
}

export function isProcConfirmedExited(proc: CaptureChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function clearKillTimer(mc: MachineCapture): void {
  if (!mc.killTimer) return;
  clearTimeout(mc.killTimer);
  mc.killTimer = null;
}

export function markMachineCaptureExited(mc: MachineCapture): void {
  mc.exited = true;
  mc.retireError = null;
  clearKillTimer(mc);
  retiringCaptures.delete(mc);
  mc.resolveExit();
}

export function failMachineCaptureRetirement(mc: MachineCapture, error: Error): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  clearKillTimer(mc);
  retiringCaptures.add(mc);
  if (!mc.retireError) {
    mc.retireError = error;
    console.error(`[screen] retire-error slot=machine ${error.message}`);
    mc.rejectExit(error);
  }
}

export function trackRetiringCapture(mc: MachineCapture): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  retiringCaptures.add(mc);
}

export function hasRetiringCaptures(): boolean {
  return retiringCaptures.size > 0;
}

export async function waitForRetiringCaptures(): Promise<void> {
  const retiring = Array.from(retiringCaptures);
  for (const mc of retiring) {
    if (mc.retireError) throw mc.retireError;
  }
  await Promise.all(retiring.map((mc) => mc.exitPromise));
}

function signalProc(
  proc: CaptureChildProcess,
  signal: NodeJS.Signals,
): { sent: boolean; error: Error | null } {
  try {
    return { sent: proc.kill(signal) !== false, error: null };
  } catch (err) {
    return { sent: false, error: err instanceof Error ? err : new Error(String(err)) };
  }
}

/** Returns true when the signal was delivered; otherwise settles the retirement. */
function deliverRetireSignal(mc: MachineCapture, signal: NodeJS.Signals, label: string): boolean {
  const { sent, error } = signalProc(mc.proc, signal);
  if (sent) return true;
  if (isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return false;
  }
  failMachineCaptureRetirement(
    mc,
    new Error(
      `failed to ${label} retiring capture-helper pid=${mc.proc.pid ?? 0}${error ? `: ${error.message}` : ''}`,
    ),
  );
  return false;
}

function scheduleKillTimer(mc: MachineCapture, ms: number, fire: () => void): void {
  mc.killTimer = setTimeout(() => {
    mc.killTimer = null;
    if (mc.exited || isProcConfirmedExited(mc.proc)) {
      markMachineCaptureExited(mc);
      return;
    }
    fire();
  }, ms);
  mc.killTimer.unref?.();
}

export function killMachineCaptureProc(mc: MachineCapture): void {
  if (mc.exited || isProcConfirmedExited(mc.proc)) {
    markMachineCaptureExited(mc);
    return;
  }
  if (!deliverRetireSignal(mc, 'SIGTERM', 'signal')) return;
  if (mc.killTimer) return;
  scheduleKillTimer(mc, screenTiming.killGraceMs(), () => {
    log('sigkill', `pid=${mc.proc.pid ?? 0} ignored SIGTERM`);
    if (!deliverRetireSignal(mc, 'SIGKILL', 'SIGKILL')) return;
    scheduleKillTimer(mc, screenTiming.postKillGraceMs(), () => {
      failMachineCaptureRetirement(
        mc,
        new Error(
          `retiring capture-helper pid=${mc.proc.pid ?? 0} did not confirm exit after SIGKILL`,
        ),
      );
    });
  });
}

// --- spawn + negotiation ---

/** v2 streams use a node-owned broker socket: a pre-v2 broker left on the shared default
 *  socket (e.g. by an older global capture-helper serving recordings) would otherwise answer
 *  the stream and silently pin this node to the v1 grid-only protocol. An explicit
 *  CAPTURE_HELPER_SOCKET still wins. */
export function helperSpawnEnv(
  version: 1 | 2,
  env: NodeJS.ProcessEnv = process.env,
  uid = process.getuid?.() ?? 0,
): NodeJS.ProcessEnv {
  if (version !== 2 || env.CAPTURE_HELPER_SOCKET) return env;
  return { ...env, CAPTURE_HELPER_SOCKET: `/tmp/capture-helper-${uid}-node-v2.sock` };
}

function launch(version: 1 | 2): CaptureChildProcess {
  log('spawn', `protocol=${version}`);
  return spawnProcess(resolvedCaptureHelperPath(), helperSpawnArgs(version), {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: helperSpawnEnv(version),
  });
}

function handleNegotiationLine(mc: MachineCapture, line: string, handlers: HelperProcessHandlers) {
  const event = parseHelperEvent(line);
  if (event.type === 'hello' && event.protocolVersion === 2) {
    if (mc.helloTimer) clearTimeout(mc.helloTimer);
    mc.helloTimer = null;
    mc.protocol = 2;
    log('negotiated', `protocol=2 pid=${mc.proc.pid ?? 0}`);
    handlers.onReady(mc);
    return;
  }
  // A busy host fails the same way in v1; falling back would only hide the real error.
  if (event.type === 'error' && event.code === 'capture_busy') {
    mc.negotiationError = new Error(event.message);
  }
  console.log(`[screen] capture-helper: ${line}`);
}

function armHelloTimer(mc: MachineCapture, handlers: HelperProcessHandlers): void {
  mc.helloTimer = setTimeout(
    () => fallbackToV1(mc, 'no hello', handlers),
    screenTiming.helloTimeoutMs(),
  );
  mc.helloTimer.unref?.();
}

/**
 * Relaunches a helper that exited because another capture held the host, after a short backoff.
 * Queued adds stay queued. Returns false once the retries are spent. The wait uses `helloTimer`,
 * so disposing the owner cancels it.
 */
function retryBusyHost(mc: MachineCapture, handlers: HelperProcessHandlers): boolean {
  const delay = screenTiming.busyRetryDelaysMs()[mc.busyRetries];
  if (delay === undefined) return false;
  mc.busyRetries += 1;
  clearHelloTimer(mc);
  log('capture-busy', `retry=${mc.busyRetries} delayMs=${delay}`);
  mc.helloTimer = setTimeout(() => {
    mc.negotiationError = null;
    mc.proc = launch(2);
    wireProc(mc, mc.proc, handlers);
    armHelloTimer(mc, handlers);
  }, delay);
  return true;
}

/** An old helper rejected `--protocol-version`, exited, or never said `hello`. */
function fallbackToV1(mc: MachineCapture, reason: string, handlers: HelperProcessHandlers): void {
  if (mc.protocol !== 'negotiating' || mc.disposed) return;
  if (mc.helloTimer) clearTimeout(mc.helloTimer);
  mc.helloTimer = null;
  log('protocol-fallback', `v1 (${reason})`);
  const rejected = mc.proc;
  if (!isProcConfirmedExited(rejected)) {
    // It never received a command; a hard kill cannot lose any capture state.
    signalProc(rejected, 'SIGKILL');
  }
  mc.protocol = 1;
  mc.buffer = Buffer.alloc(0);
  mc.proc = launch(1);
  wireProc(mc, mc.proc, handlers);
  handlers.onReady(mc);
}

function wireStderr(
  mc: MachineCapture,
  proc: CaptureChildProcess,
  handlers: HelperProcessHandlers,
) {
  let pending = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    if (mc.proc !== proc || mc.disposed) return;
    pending += chunk.toString();
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      if (mc.proc !== proc || mc.disposed) return;
      if (!line.trim()) continue;
      if (mc.protocol === 'negotiating') handleNegotiationLine(mc, line, handlers);
      else handlers.onStderrLine(mc, line);
    }
  });
}

function wireProc(mc: MachineCapture, proc: CaptureChildProcess, handlers: HelperProcessHandlers) {
  proc.stdin?.on('error', (err) => {
    if (mc.proc !== proc) return;
    log('stdin-error', err.message);
    if (!mc.disposed) handlers.onDead(mc, `stdin error: ${err.message}`, err);
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    if (mc.proc === proc && !mc.disposed && mc.protocol !== 'negotiating') {
      handlers.onStdout(mc, chunk);
    }
  });
  wireStderr(mc, proc, handlers);
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (mc.proc !== proc) return;
    if (mc.protocol === 'negotiating' && !mc.disposed && !mc.negotiationError) {
      fallbackToV1(mc, `exited code=${code} signal=${signal ?? 'none'}`, handlers);
      return;
    }
    if (mc.negotiationError && !mc.disposed && retryBusyHost(mc, handlers)) return;
    markMachineCaptureExited(mc);
    handlers.onDead(
      mc,
      `exit code=${code} signal=${signal ?? 'none'} sessions=${mc.sessions.size}`,
      mc.negotiationError ?? undefined,
    );
  };
  proc.on('exit', (code, signal) => {
    // `capture_busy` can still be in the pipe when the exit arrives, and it decides between a retry
    // and v1. The hello timer bounds the wait.
    if (mc.proc === proc && mc.protocol === 'negotiating' && !mc.disposed && proc.stderr) {
      if (!proc.stderr.readableEnded) {
        proc.stderr.once('end', () => onExit(code, signal));
        return;
      }
    }
    onExit(code, signal);
  });
  proc.on('error', (err) => {
    if (mc.proc !== proc) return;
    if (mc.protocol === 'negotiating' && !mc.disposed) {
      fallbackToV1(mc, `spawn error: ${err.message}`, handlers);
      return;
    }
    const confirmedGone = proc.pid == null || isProcConfirmedExited(proc);
    if (confirmedGone) markMachineCaptureExited(mc);
    handlers.onDead(mc, `error: ${err.message}`, err);
    if (!confirmedGone) failMachineCaptureRetirement(mc, err);
  });
}

export function spawnMachineCapture(handlers: HelperProcessHandlers): MachineCapture {
  let resolveExit = () => {};
  let rejectExit = (_err: Error) => {};
  const exitPromise = new Promise<void>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  // Retirement failures surface through waitForRetiringCaptures (mc.retireError), not here.
  exitPromise.catch((err: unknown) => {
    console.warn(`[screen] retire-unconfirmed ${err instanceof Error ? err.message : String(err)}`);
  });
  const mc: MachineCapture = {
    proc: launch(2),
    protocol: 'negotiating',
    helloTimer: null,
    negotiationError: null,
    busyRetries: 0,
    sessions: new Map(),
    sinkToTarget: new Map(),
    windowIndexToTarget: new Map(),
    buffer: Buffer.alloc(0),
    pendingAdd: null,
    addQueue: [],
    nextSessionOrdinal: 0,
    nextGeneration: 0,
    disposed: false,
    exited: false,
    exitPromise,
    resolveExit,
    rejectExit,
    retireError: null,
    killTimer: null,
  };
  wireProc(mc, mc.proc, handlers);
  armHelloTimer(mc, handlers);
  return mc;
}

export function clearHelloTimer(mc: MachineCapture): void {
  if (mc.helloTimer) clearTimeout(mc.helloTimer);
  mc.helloTimer = null;
}
