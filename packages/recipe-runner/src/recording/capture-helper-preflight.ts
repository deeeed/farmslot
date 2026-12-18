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
  /** Maximum age of a capture-helper broker daemon before surfacing a stale diagnostic (default 4 hours). */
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
  | { ok: true; state: 'clean' | 'healthy'; detail?: string }
  | { ok: false; code: string; message: string; suggestedFix: string };

export interface CaptureHelperLockDiagnostic {
  code: string;
  message: string;
  suggestedFix: string;
}

export interface CaptureSlotWait {
  waitMs: number;
  pollMs: number;
}

/**
 * capture-helper refused before touching ScreenCaptureKit: another of its commands holds this
 * host user's capture lock.
 */
export class CaptureSlotBusy extends Error {}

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
  let inspectedBusyLock = false;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof CaptureSlotBusy)) throw error;
      if (!inspectedBusyLock && preflight !== false && wait.waitMs > 0) {
        inspectedBusyLock = true;
        const lockIssue = await inspectCaptureLockOnBusy(preflight);
        if (lockIssue) throw new CaptureSlotBusy(`${lockIssue.message} ${lockIssue.suggestedFix}`);
      }
      if (Date.now() + wait.pollMs > deadline)
        throw new CaptureSlotBusy(
          `${wait.waitMs > 0 ? `Waited ${Math.round(wait.waitMs / 1000)} s for this host's capture slot; a` : 'A'}nother capture-helper command, likely a recording in another slot, holds it (capture_busy; lock /tmp/capture-helper-<uid>.lock).`,
        );
    }
    await delay(wait.pollMs, undefined, { signal });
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
      lockPath: paths.lockPath,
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
      lockPath: paths.lockPath,
      maxForeignLockAgeMs,
      now,
    });
  }
  const holders = await findLegacyCaptureHelperHolders(paths.lockPath);
  for (const holder of holders) {
    if (holder.pid === process.pid || !isPidAlive(holder.pid)) continue;
    const diagnostic = await classifyDirectLockHolder({
      pid: holder.pid,
      lockPath: paths.lockPath,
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
    ok: false,
    code: 'capture_helper_stale_daemon',
    message: `capture-helper daemon pid ${hello.brokerPid} is ${ageLabel} old (limit ${limitLabel}; ${sessionDetail}) and was left running to preserve foreign capture leases.`,
    suggestedFix: `Wait for active sessions to finish, restart the daemon (\`kill ${hello.brokerPid}\`), or pass --record-video=off.`,
  };
}

function unhealthyDaemonResult(
  pid: number | undefined,
  socketPath: string,
  reason: string,
): CaptureHelperPreflightResult {
  const pidText = pid !== undefined ? ` pid ${pid}` : '';
  const killHint =
    pid !== undefined
      ? `Stop the unresponsive daemon (\`kill ${pid}\`) and retry`
      : `Inspect processes holding ${socketPath} and retry`;
  return {
    ok: false,
    code: 'capture_helper_unhealthy_daemon',
    message: `capture-helper daemon${pidText} at ${socketPath} failed preflight health probe (${reason}).`,
    suggestedFix: `${killHint}, or pass --record-video=off.`,
  };
}

async function classifyDirectLockHolder(input: {
  pid: number;
  commandHint?: string;
  startedAtMs?: number;
  lockPath: string;
  maxForeignLockAgeMs: number;
  now: () => number;
  observedProcess?: ProcessObservation;
}): Promise<CaptureHelperLockDiagnostic | null> {
  const { pid, commandHint, startedAtMs, lockPath, maxForeignLockAgeMs, now, observedProcess } =
    input;
  const info = observedProcess ?? (await inspectProcess(pid));
  const ageMs = startedAtMs !== undefined ? Math.max(0, now() - startedAtMs) : info?.ageMs;
  const command = commandHint ?? extractCaptureCommand(info?.command);
  const ageLabel = ageMs !== undefined ? ` (age ${formatDuration(ageMs)})` : '';

  if (command === 'stream' || command === 'capture') {
    return {
      code: 'capture_busy',
      message: `Host capture lock (${lockPath}) is held by persistent capture-helper ${command} pid ${pid}${ageLabel}; waiting 600 s will not clear an active live stream.`,
      suggestedFix: `Stop the live stream holding pid ${pid} or run with --record-video=off.`,
    };
  }
  if (ageMs !== undefined && ageMs > maxForeignLockAgeMs) {
    const label = command ? `capture-helper ${command}` : info?.command || 'unknown process';
    return {
      code: 'capture_busy',
      message: `Host capture lock (${lockPath}) has been held by pid ${pid} (${label}) for ${formatDuration(ageMs)}, exceeding the ${formatDuration(maxForeignLockAgeMs)} stale lock bound.`,
      suggestedFix: `Inspect pid ${pid} (\`ps -p ${pid} -o pid,etime,command\`) and terminate it if stuck, or pass --record-video=off.`,
    };
  }
  return null;
}
