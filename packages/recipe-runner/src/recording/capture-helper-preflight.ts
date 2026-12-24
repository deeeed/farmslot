import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  type BrokerHelloDocument,
  extractCaptureCommand,
  findLegacyCaptureHelperHolders,
  formatDuration,
  inspectProcess,
  isPidAlive,
  lstatIfPresent,
  parseCaptureLockMarker,
  type ParsedLockMarker,
  parsePsEtimeMs,
  probeBrokerSocket,
  PROCESS_INSPECT_TIMEOUT_MS,
  type ProcessObservation,
  readLockMarker,
  resolveProcessAgeMs,
} from './capture-helper-probe.js';

export { parseCaptureLockMarker, parsePsEtimeMs };

const DEFAULT_MAX_DAEMON_AGE_MS = 4 * 60 * 60_000;
const DEFAULT_MAX_FOREIGN_LOCK_AGE_MS = 15 * 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const BROKER_STARTUP_GRACE_MS = 5_000;

export interface CaptureHelperPreflightOptions {
  /** Override lock file path (defaults to CAPTURE_HELPER_TEST_ACCESS_PATH or /tmp/capture-helper-<uid>.lock). */
  lockPath?: string;
  /** Override broker socket path (defaults to CAPTURE_HELPER_TEST_SOCKET_PATH / CAPTURE_HELPER_SOCKET / /tmp/capture-helper-<uid>.sock). */
  socketPath?: string;
  /** Advisory uptime threshold for a healthy capture-helper broker daemon before emitting a warning (default 4 hours). */
  maxDaemonAgeMs?: number;
  /** Maximum age of a non-broker direct lock holder before failing fast instead of waiting 600 s (default 15 minutes). */
  maxForeignLockAgeMs?: number;
  /** Timeout for the Unix socket connect + hello handshake probe (default 2 s). */
  probeTimeoutMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Environment override for path resolution. */
  env?: NodeJS.ProcessEnv;
}

export type CaptureHelperPreflightResult =
  | { ok: true; state: 'clean' | 'healthy'; detail?: string; warning?: string }
  | { ok: false; code: string; message: string; suggestedFix: string };

export interface CaptureHelperLockDiagnostic {
  code: string;
  message: string;
  suggestedFix: string;
}

export interface CaptureSlotWait {
  /** Bounds the wait for the slot: no attempt starts after it. One already started keeps its own limits. */
  waitMs: number;
  pollMs: number;
}

/**
 * capture-helper refused before touching ScreenCaptureKit: another of its commands holds this
 * host user's capture lock.
 */
export class CaptureSlotBusy extends Error {}

/**
 * Every slot on the host records through one broker, so a worker that stops it ends the other
 * slots' recordings. Busy and unhealthy reports leave the holder to the operator.
 */
const SHARED_HOLDER_ADVICE =
  'Every slot on this host shares it: do not stop its process or touch its lock or socket files. Retry later, report it to the operator, or pass --record-video=off.';

/**
 * Retries `attempt` while another finite recording holds the capture slot, or
 * fails fast when the lock is held by a persistent stream or stale process.
 */
export async function whenCaptureSlotFree<T>(
  attempt: () => Promise<T>,
  wait: CaptureSlotWait,
  signal: AbortSignal | undefined,
  preflight: CaptureHelperPreflightOptions | false,
): Promise<T> {
  const deadline = Date.now() + wait.waitMs;
  const inspect = preflight !== false && wait.waitMs > 0 ? preflight : undefined;
  let inspectedBusyLock = false;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof CaptureSlotBusy)) throw error;
    }
    if (inspect && !inspectedBusyLock) {
      inspectedBusyLock = true;
      const lockIssue = await inspectCaptureLockOnBusy(inspect, inspectionMs(deadline));
      if (lockIssue) throw new CaptureSlotBusy(`${lockIssue.message} ${lockIssue.suggestedFix}`);
    }
    const outdated = inspect && (await findOutdatedBroker(inspect, deadline));
    if (inspect && outdated) await outdatedBrokerExit(outdated, inspect, wait, deadline, signal);
    // Jitter keeps slots refused together from retrying together.
    const pauseMs = wait.pollMs * (outdated ? Math.random() : 0.5 + Math.random());
    await delay(Math.max(0, Math.min(pauseMs, deadline - Date.now())), undefined, { signal });
    if (Date.now() >= deadline)
      throw new CaptureSlotBusy(
        `${wait.waitMs > 0 ? `Waited ${Math.round(wait.waitMs / 1000)} s for this host's capture slot; a` : 'A'}nother capture-helper command, likely a recording in another slot, holds it (capture_busy). ${SHARED_HOLDER_ADVICE}`,
      );
  }
}

/** What a process lookup may take of the wait; `execFile` reads 0 as no limit. */
const inspectionMs = (deadline: number) =>
  Math.max(1, Math.min(PROCESS_INSPECT_TIMEOUT_MS, deadline - Date.now()));

interface OutdatedBroker {
  pid: number;
  version: string;
  /** Started without an idle timeout, so waiting never ends it. */
  persistent: boolean;
}

/**
 * The live broker, when it is too old for this caller and refuses it with `capture_busy` until
 * it exits. As in capture-helper, output roots need the capability, and a broker without any
 * capabilities serves only callers of its own socket.
 */
async function findOutdatedBroker(
  options: CaptureHelperPreflightOptions,
  deadline: number,
): Promise<OutdatedBroker | null> {
  const leftMs = deadline - Date.now();
  if (leftMs <= 0) return null;
  const paths = resolveCaptureHelperPaths(options);
  const marker = await readLockMarker(paths.lockPath);
  if (marker?.kind !== 'broker' || !marker.pid || !isPidAlive(marker.pid)) return null;
  const probe = await probeBrokerSocket(
    marker.socketPath ?? paths.socketPath,
    Math.min(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS, leftMs),
  );
  if (probe.kind !== 'hello') return null;
  const pid = marker.pid;
  const { brokerVersion: version, capabilities } = probe.hello;
  const needsOutputRoots = (options.env ?? process.env).CAPTURE_HELPER_OUTPUT_ROOTS !== undefined;
  const serves = needsOutputRoots
    ? capabilities?.includes('output_roots_v1')
    : capabilities || markerTargetsSocket(marker, paths.socketPath);
  if (serves) return null;
  const command = (await inspectProcess(pid, inspectionMs(deadline)))?.command ?? '';
  const idleTimeout = /\s--idle-timeout\s+(\S+)/u.exec(command)?.[1];
  return { pid, version, persistent: /\sdaemon\b/u.test(command) && !(Number(idleTimeout) > 0) };
}

/**
 * Waits for an outdated broker to give up the lock without connecting to it. Each connection restarts its
 * idle timeout, so slots that keep retrying hold it open and never record.
 */
async function outdatedBrokerExit(
  broker: OutdatedBroker,
  options: CaptureHelperPreflightOptions,
  wait: CaptureSlotWait,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const holder = `an older capture-helper broker (${broker.version || 'unknown version'}, pid ${broker.pid}) that cannot serve this recording`;
  if (broker.persistent)
    throw new CaptureSlotBusy(
      `This host's capture slot is held by ${holder} and has no idle timeout, so waiting will not free it (capture_busy). ${SHARED_HOLDER_ADVICE}`,
    );
  const { lockPath } = resolveCaptureHelperPaths(options);
  while (isPidAlive(broker.pid) && (await readLockMarker(lockPath))?.pid === broker.pid) {
    const leftMs = deadline - Date.now();
    if (leftMs <= 0)
      throw new CaptureSlotBusy(
        `Waited ${Math.round(wait.waitMs / 1000)} s for this host's capture slot, held by ${holder} and still in use by other commands (capture_busy). ${SHARED_HOLDER_ADVICE}`,
      );
    await delay(Math.min(wait.pollMs, leftMs), undefined, { signal });
  }
}

/** Resolve host lock and broker socket paths using capture-helper's exact precedence. */
export function resolveCaptureHelperPaths(options: CaptureHelperPreflightOptions = {}): {
  lockPath: string;
  socketPath: string;
} {
  const env = options.env ?? process.env;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const lockPath =
    options.lockPath ?? env.CAPTURE_HELPER_TEST_ACCESS_PATH ?? `/tmp/capture-helper-${uid}.lock`;
  let socketPath = options.socketPath;
  if (!socketPath) {
    if (env.CAPTURE_HELPER_TEST_SOCKET_PATH) {
      socketPath = env.CAPTURE_HELPER_TEST_SOCKET_PATH;
    } else if (env.CAPTURE_HELPER_SOCKET) {
      socketPath = env.CAPTURE_HELPER_SOCKET;
    } else if (env.CAPTURE_HELPER_TEST_ACCESS_PATH) {
      const hex = createHash('sha256')
        .update(env.CAPTURE_HELPER_TEST_ACCESS_PATH)
        .digest()
        .subarray(0, 8)
        .toString('hex');
      socketPath = `/tmp/ch-${uid}-${hex}.sock`;
    } else {
      socketPath = `/tmp/capture-helper-${uid}.sock`;
    }
  }
  return { lockPath, socketPath };
}

/**
 * Bounded read-only health and age probe before starting a recorded run.
 * Keeps the configured socket endpoint strictly authoritative (never redirecting onto
 * another broker from a lock marker), never terminates live daemons or unlinks sockets
 * outside capture-helper's own flock, and fails fast on wedged/stale daemons or
 * persistent live streams instead of hanging 600 s on capture_busy.
 */
export async function preflightCaptureHelper(
  options: CaptureHelperPreflightOptions = {},
): Promise<CaptureHelperPreflightResult> {
  const paths = resolveCaptureHelperPaths(options);
  const config: PreflightConfig = {
    maxDaemonAgeMs: options.maxDaemonAgeMs ?? DEFAULT_MAX_DAEMON_AGE_MS,
    maxForeignLockAgeMs: options.maxForeignLockAgeMs ?? DEFAULT_MAX_FOREIGN_LOCK_AGE_MS,
    probeTimeoutMs: options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    now: options.now ?? Date.now,
  };
  const marker = await readLockMarker(paths.lockPath);
  const socketPath = paths.socketPath;

  const socketStat = await lstatIfPresent(socketPath);
  if (socketStat?.isSocket()) {
    return probeBoundSocket(socketPath, marker, config);
  }
  if (markerTargetsSocket(marker, socketPath) && marker?.pid && isPidAlive(marker.pid)) {
    return probeBrokerWithoutSocket(marker, socketPath, config);
  }
  if (marker?.kind === 'direct' && marker.pid && isPidAlive(marker.pid)) {
    const diagnostic = await classifyDirectLockHolder({
      pid: marker.pid,
      commandHint: marker.command,
      startedAtMs: marker.startedAtMs,
      maxForeignLockAgeMs: config.maxForeignLockAgeMs,
      now: config.now,
    });
    if (diagnostic) return { ok: false, ...diagnostic };
  }
  return { ok: true, state: 'clean' };
}

interface PreflightConfig {
  maxDaemonAgeMs: number;
  maxForeignLockAgeMs: number;
  probeTimeoutMs: number;
  now: () => number;
}

function markerTargetsSocket(marker: ParsedLockMarker | null, socketPath: string): boolean {
  if (marker?.kind !== 'broker') return false;
  if (!marker.socketPath) return true;
  return path.resolve(marker.socketPath) === path.resolve(socketPath);
}

async function probeBoundSocket(
  socketPath: string,
  marker: ParsedLockMarker | null,
  config: PreflightConfig,
): Promise<CaptureHelperPreflightResult> {
  const sameSocketMarker = markerTargetsSocket(marker, socketPath);
  const liveBrokerPid =
    sameSocketMarker && marker?.pid && isPidAlive(marker.pid) ? marker.pid : undefined;
  let probe = await probeBrokerSocket(socketPath, config.probeTimeoutMs);
  if (probe.kind === 'refused' && liveBrokerPid) {
    await delay(200);
    probe = await probeBrokerSocket(socketPath, config.probeTimeoutMs);
  }
  if (probe.kind === 'hello') {
    return evaluateLiveBroker({
      hello: probe.hello,
      marker: sameSocketMarker ? marker : null,
      ...config,
    });
  }
  if (probe.kind === 'refused') {
    if (!liveBrokerPid) {
      return {
        ok: true,
        state: 'clean',
        detail: `Stale capture-helper socket at ${socketPath} has no live listener; native capture-helper will recover under flock.`,
      };
    }
    return unhealthyDaemonResult(
      liveBrokerPid,
      socketPath,
      'connection refused while broker PID is still alive',
    );
  }
  if (probe.kind === 'timeout' || probe.kind === 'error') {
    const reason =
      probe.kind === 'timeout'
        ? `handshake timed out after ${config.probeTimeoutMs}ms`
        : probe.message;
    return unhealthyDaemonResult(sameSocketMarker ? marker?.pid : undefined, socketPath, reason);
  }
  return { ok: true, state: 'clean' };
}

async function probeBrokerWithoutSocket(
  marker: ParsedLockMarker,
  socketPath: string,
  config: PreflightConfig,
): Promise<CaptureHelperPreflightResult> {
  const ageMs = await resolveProcessAgeMs(marker.pid!, marker.startedAtMs, config.now);
  if (ageMs !== undefined && ageMs < BROKER_STARTUP_GRACE_MS) {
    await delay(200);
    const retry = await probeBrokerSocket(socketPath, config.probeTimeoutMs);
    if (retry.kind === 'hello') {
      return evaluateLiveBroker({ hello: retry.hello, marker, ...config });
    }
  }
  return unhealthyDaemonResult(
    marker.pid,
    socketPath,
    'broker holds the host lock without a listening socket',
  );
}

/**
 * Inspect the host capture lock once after a capture_busy refusal so persistent
 * streams or stuck direct holders fail fast instead of waiting 600 s.
 */
export async function inspectCaptureLockOnBusy(
  options: CaptureHelperPreflightOptions = {},
  timeoutMs = PROCESS_INSPECT_TIMEOUT_MS,
): Promise<CaptureHelperLockDiagnostic | null> {
  const paths = resolveCaptureHelperPaths(options);
  const maxForeignLockAgeMs = options.maxForeignLockAgeMs ?? DEFAULT_MAX_FOREIGN_LOCK_AGE_MS;
  const now = options.now ?? Date.now;
  const marker = await readLockMarker(paths.lockPath);
  if (marker?.kind === 'broker') return null;
  if (marker?.kind === 'direct' && marker.pid && isPidAlive(marker.pid)) {
    return classifyDirectLockHolder({
      pid: marker.pid,
      commandHint: marker.command,
      startedAtMs: marker.startedAtMs,
      maxForeignLockAgeMs,
      now,
      timeoutMs,
    });
  }
  const holders = await findLegacyCaptureHelperHolders(paths.lockPath, timeoutMs);
  for (const holder of holders) {
    if (holder.pid === process.pid || !isPidAlive(holder.pid)) continue;
    const diagnostic = await classifyDirectLockHolder({
      pid: holder.pid,
      maxForeignLockAgeMs,
      now,
      observedProcess: holder,
    });
    if (diagnostic) return diagnostic;
  }
  return null;
}

async function evaluateLiveBroker(input: {
  hello: BrokerHelloDocument;
  marker: ParsedLockMarker | null;
  maxDaemonAgeMs: number;
  now: () => number;
}): Promise<CaptureHelperPreflightResult> {
  const { hello, marker, maxDaemonAgeMs, now } = input;
  const startedAtMs =
    hello.brokerStartedAtUnixSeconds !== undefined
      ? hello.brokerStartedAtUnixSeconds * 1000
      : marker?.startedAtMs;
  const ageMs = await resolveProcessAgeMs(hello.brokerPid, startedAtMs, now);
  if (ageMs === undefined || ageMs <= maxDaemonAgeMs) {
    return { ok: true, state: 'healthy' };
  }

  const ageLabel = formatDuration(ageMs);
  const limitLabel = formatDuration(maxDaemonAgeMs);
  const sessionDetail =
    hello.activeSessionCount !== undefined
      ? `${hello.activeSessionCount} active session(s)`
      : 'active session count unknown (older capture-helper binary)';
  return {
    ok: true,
    state: 'healthy',
    warning: `capture-helper daemon pid ${hello.brokerPid} has been running for ${ageLabel} (advisory threshold ${limitLabel}; ${sessionDetail}). Handshake succeeded; continuing without interruption.`,
  };
}

function unhealthyDaemonResult(
  pid: number | undefined,
  socketPath: string,
  reason: string,
): CaptureHelperPreflightResult {
  const pidText = pid !== undefined ? ` pid ${pid}` : '';
  return {
    ok: false,
    code: 'capture_helper_unhealthy_daemon',
    message: `capture-helper daemon${pidText} at ${socketPath} failed preflight health probe (${reason}).`,
    suggestedFix: SHARED_HOLDER_ADVICE,
  };
}

async function classifyDirectLockHolder(input: {
  pid: number;
  commandHint?: string;
  startedAtMs?: number;
  maxForeignLockAgeMs: number;
  now: () => number;
  observedProcess?: ProcessObservation;
  timeoutMs?: number;
}): Promise<CaptureHelperLockDiagnostic | null> {
  const { pid, commandHint, startedAtMs, maxForeignLockAgeMs, now, observedProcess } = input;
  const info = observedProcess ?? (await inspectProcess(pid, input.timeoutMs));
  const ageMs = startedAtMs !== undefined ? Math.max(0, now() - startedAtMs) : info?.ageMs;
  const command = commandHint ?? extractCaptureCommand(info?.command);
  const ageLabel = ageMs !== undefined ? ` (age ${formatDuration(ageMs)})` : '';

  if (command === 'stream' || command === 'capture') {
    return {
      code: 'capture_busy',
      message: `Host capture lock is held by persistent capture-helper ${command} pid ${pid}${ageLabel}; waiting 600 s will not clear an active live stream.`,
      suggestedFix: SHARED_HOLDER_ADVICE,
    };
  }
  if (ageMs !== undefined && ageMs > maxForeignLockAgeMs) {
    const label = command ? `capture-helper ${command}` : info?.command || 'unknown process';
    return {
      code: 'capture_busy',
      message: `Host capture lock has been held by pid ${pid} (${label}) for ${formatDuration(ageMs)}, exceeding the ${formatDuration(maxForeignLockAgeMs)} stale lock bound.`,
      suggestedFix: SHARED_HOLDER_ADVICE,
    };
  }
  return null;
}
