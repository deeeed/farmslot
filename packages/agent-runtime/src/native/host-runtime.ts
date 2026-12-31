import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync, watch } from 'node:fs';
import { join } from 'node:path';

import { RUNTIME_VERSION } from '../version.js';

import { NATIVE_HOST_VERSION_SKEW } from './host-unavailable.js';
import { type HostIdentity, NATIVE_HOST_EVAL_CAPSULE_VERSION, requestHost } from './ipc.js';
import { currentRuntimeBuild, currentRuntimeEnvFingerprint } from './runtime-build.js';
import { durableWrite, readJson, type RecordedProcess, recordedProcessAlive } from './storage.js';

/** Marker recorded before a graceful retirement so the next host distinguishes it from a crash. */
export const NATIVE_HOST_GRACEFUL_RETIRE_FILE = 'graceful-retire.json';

/**
 * Explicit native-host IPC/session protocol version.
 * Bump only for declared breaking protocol changes between client/node and detached host.
 */
export const NATIVE_HOST_PROTOCOL_VERSION = 1;
/**
 * Oldest native-host protocol version this client/node can still serve launches against.
 * Bump only when a declared breaking change prevents older hosts from serving new launches.
 */
export const NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION = 1;

export interface NativeHostRuntimeCheckOptions {
  /** Compare inherited provider and GUI-session env fingerprint (default: true). */
  compareEnv?: boolean;
  /** Override node protocol version (primarily for compatibility tests). */
  nodeProtocolVersion?: number;
  /** Override minimum supported host protocol version (primarily for compatibility tests). */
  nodeMinSupportedProtocolVersion?: number;
}

export interface NativeHostCompatibility {
  /** True when the host protocol is compatible with this node/client (launch may proceed). */
  compatible: boolean;
  /** True when version, build hash, env fingerprint, or protocol version differs from this node. */
  drifted: boolean;
  /** Human-readable drift reasons (empty when the host matches this exact runtime). */
  reasons: string[];
  /** Declared breaking protocol incompatibility reason when `compatible` is false. */
  incompatibilityReason?: string;
  nodeVersion: string;
  nodeBuild: string;
  nodeEnvFingerprint: string;
  nodeProtocolVersion: number;
  nodeMinSupportedProtocolVersion: number;
  hostVersion: string;
  hostBuild: string;
  hostEnvFingerprint?: string;
  hostProtocolVersion?: number;
  hostMinSupportedProtocolVersion?: number;
}

function isValidProtocolVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Evaluate compatibility between this node/client and a running detached native host.
 *
 * Standing rule: non-breaking version, build-hash, or env-fingerprint differences warn and allow
 * launches to continue while idle refresh upgrades the host once no sessions are busy. Only a
 * declared breaking protocol incompatibility refuses new launches before they start.
 */
export function checkNativeHostCompatibility(
  host: HostIdentity,
  options: NativeHostRuntimeCheckOptions = {},
): NativeHostCompatibility {
  const compareEnv = options.compareEnv ?? true;
  const nodeProtocolVersion = options.nodeProtocolVersion ?? NATIVE_HOST_PROTOCOL_VERSION;
  const nodeMinSupportedProtocolVersion =
    options.nodeMinSupportedProtocolVersion ?? NATIVE_HOST_MIN_SUPPORTED_PROTOCOL_VERSION;
  const nodeBuild = currentRuntimeBuild();
  const nodeEnvFingerprint = currentRuntimeEnvFingerprint();
  const hostVersion = host.runtimeVersion ?? 'unknown (legacy)';
  const hostBuild = host.runtimeBuild ?? 'unknown';

  let incompatibilityReason: string | undefined;
  if (host.protocolVersion !== undefined && !isValidProtocolVersion(host.protocolVersion)) {
    incompatibilityReason = `host declared invalid protocolVersion (${String(host.protocolVersion)})`;
  } else if (
    host.minSupportedProtocolVersion !== undefined &&
    !isValidProtocolVersion(host.minSupportedProtocolVersion)
  ) {
    incompatibilityReason = `host declared invalid minSupportedProtocolVersion (${String(host.minSupportedProtocolVersion)})`;
  } else {
    // Hosts predating explicit protocolVersion speak the initial protocol v1 baseline.
    const effectiveHostProtocol = host.protocolVersion ?? 1;
    if (effectiveHostProtocol < nodeMinSupportedProtocolVersion) {
      incompatibilityReason = `host protocol v${effectiveHostProtocol} is below node minimum supported protocol v${nodeMinSupportedProtocolVersion}`;
    } else if (
      host.minSupportedProtocolVersion !== undefined &&
      nodeProtocolVersion < host.minSupportedProtocolVersion
    ) {
      incompatibilityReason = `node protocol v${nodeProtocolVersion} is below host minimum supported protocol v${host.minSupportedProtocolVersion}`;
    }
  }

  const reasons: string[] = [];
  if (host.runtimeVersion !== RUNTIME_VERSION) {
    reasons.push(`version ${hostVersion} != ${RUNTIME_VERSION}`);
  }
  if (host.runtimeBuild !== nodeBuild) {
    reasons.push(`build ${hostBuild.slice(0, 12)} != ${nodeBuild.slice(0, 12)}`);
  }
  if (
    compareEnv &&
    host.runtimeEnvFingerprint !== undefined &&
    host.runtimeEnvFingerprint !== nodeEnvFingerprint
  ) {
    reasons.push(
      `env ${host.runtimeEnvFingerprint.slice(0, 12)} != ${nodeEnvFingerprint.slice(0, 12)}`,
    );
  }
  if (host.protocolVersion !== undefined && host.protocolVersion !== nodeProtocolVersion) {
    reasons.push(`protocol v${host.protocolVersion} != v${nodeProtocolVersion}`);
  }

  return {
    compatible: incompatibilityReason === undefined,
    drifted: reasons.length > 0,
    reasons,
    ...(incompatibilityReason ? { incompatibilityReason } : {}),
    nodeVersion: RUNTIME_VERSION,
    nodeBuild,
    nodeEnvFingerprint,
    nodeProtocolVersion,
    nodeMinSupportedProtocolVersion,
    hostVersion,
    hostBuild,
    ...(host.runtimeEnvFingerprint !== undefined
      ? { hostEnvFingerprint: host.runtimeEnvFingerprint }
      : {}),
    ...(host.protocolVersion !== undefined ? { hostProtocolVersion: host.protocolVersion } : {}),
    ...(host.minSupportedProtocolVersion !== undefined
      ? { hostMinSupportedProtocolVersion: host.minSupportedProtocolVersion }
      : {}),
  };
}

/** True when the host can serve launches from this node/client without a breaking protocol mismatch. */
export function nativeHostIsProtocolCompatible(
  host: HostIdentity,
  options: NativeHostRuntimeCheckOptions = {},
): boolean {
  return checkNativeHostCompatibility(host, options).compatible;
}

/** Format a structured warning when launching on a protocol-compatible host with version/build/env drift. */
export function formatNativeHostDriftWarning(
  compat: NativeHostCompatibility,
  busy: readonly string[] = [],
): string {
  const hostProto = compat.hostProtocolVersion ?? 1;
  const details = compat.reasons.length ? ` (${compat.reasons.join('; ')})` : '';
  const busySuffix = busy.length ? ` Busy: ${busy.join('; ')}.` : '';
  return (
    `[native] Native host runtime drift (compatible protocol v${hostProto}/v${compat.nodeProtocolVersion}): ` +
    `node ${compat.nodeVersion} (build ${compat.nodeBuild.slice(0, 12)}), ` +
    `host ${compat.hostVersion} (build ${compat.hostBuild.slice(0, 12)})${details}. ` +
    `Allowing launch; host will refresh once idle.${busySuffix}`
  );
}

/**
 * New launches refused by a host on an incompatible runtime/protocol. `busy` names the live
 * sessions that keep it running; `refreshes` says when the refusing service refreshes it on its own.
 */
export function nativeHostVersionSkew(
  host: HostIdentity,
  busy: readonly string[] = [],
  refreshes = 'It is refreshed when its service next starts, once every runner has stopped.',
  options: NativeHostRuntimeCheckOptions = {},
) {
  const compareEnv = options.compareEnv ?? true;
  const compat = checkNativeHostCompatibility(host, options);
  const currentBuild = compat.nodeBuild;
  const currentEnv = compat.nodeEnvFingerprint;
  const envDrifted =
    compareEnv &&
    host.runtimeVersion === RUNTIME_VERSION &&
    host.runtimeBuild === currentBuild &&
    host.runtimeEnvFingerprint !== undefined &&
    host.runtimeEnvFingerprint !== currentEnv;
  const nodeDetail = envDrifted
    ? `build ${currentBuild.slice(0, 12)}, env ${currentEnv.slice(0, 12)}`
    : `build ${currentBuild.slice(0, 12)}`;
  const hostDetail = envDrifted
    ? `build ${host.runtimeBuild?.slice(0, 12) ?? 'unknown'}, env ${host.runtimeEnvFingerprint!.slice(0, 12)}`
    : `build ${host.runtimeBuild?.slice(0, 12) ?? 'unknown'}`;
  const protocolDetail = compat.incompatibilityReason
    ? ` Protocol incompatibility: ${compat.incompatibilityReason}.`
    : '';
  return Object.assign(
    new Error(
      `Native host runtime version skew: node ${RUNTIME_VERSION} (${nodeDetail}), host ${host.runtimeVersion ?? 'unknown (legacy)'} (${hostDetail}).` +
        `${protocolDetail} ` +
        `Existing sessions remain available; new launches fail until the host is refreshed. ${refreshes} ` +
        (busy.length ? `Busy: ${busy.join('; ')}. ` : '') +
        'See docs/operations/native-host-refresh.md.',
    ),
    { code: NATIVE_HOST_VERSION_SKEW },
  );
}

/**
 * The host runs this installed runtime: the same version, built code, and (unless `compareEnv` is
 * false) inherited provider/GUI session environment fingerprint (legacy hosts without a recorded
 * fingerprint stay compatible). Used to decide whether an idle refresh is desirable.
 */
export function nativeHostRunsCurrentRuntime(
  host: HostIdentity,
  options: NativeHostRuntimeCheckOptions = {},
): boolean {
  const compareEnv = options.compareEnv ?? true;
  const nodeProtocolVersion = options.nodeProtocolVersion ?? NATIVE_HOST_PROTOCOL_VERSION;
  return (
    checkNativeHostCompatibility(host, options).compatible &&
    (host.protocolVersion === undefined || host.protocolVersion === nodeProtocolVersion) &&
    host.runtimeVersion === RUNTIME_VERSION &&
    host.runtimeBuild === currentRuntimeBuild() &&
    (!compareEnv ||
      host.runtimeEnvFingerprint === undefined ||
      host.runtimeEnvFingerprint === currentRuntimeEnvFingerprint())
  );
}

/** What a running host reports about its runtime, beside its capabilities. */
export interface NativeHostMetadata {
  hostRuntimeBuild?: string;
  hostEvalCapsuleVersion?: number;
  /** True when a native eval trial must not start on it: another protocol or eval capsule version. */
  hostEvalCapsuleIncompatible: boolean;
  hostUpdatePending?: true;
  hostRuntimeVersion?: string;
}

/** Without a running host, the next launch starts one on this runtime. */
export function nativeHostMetadata(host: HostIdentity | undefined): NativeHostMetadata {
  if (!host)
    return {
      hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
      hostEvalCapsuleIncompatible: false,
    };
  const pending = !nativeHostRunsCurrentRuntime(host);
  return {
    hostRuntimeBuild: host.runtimeBuild,
    hostEvalCapsuleVersion: host.evalCapsuleVersion,
    hostEvalCapsuleIncompatible:
      !nativeHostIsProtocolCompatible(host) ||
      host.evalCapsuleVersion !== NATIVE_HOST_EVAL_CAPSULE_VERSION,
    ...(pending ? { hostUpdatePending: true, hostRuntimeVersion: host.runtimeVersion } : {}),
  };
}

export function assertNativeHostRuntime(
  host: HostIdentity,
  onWarning: (warning: string, compat: NativeHostCompatibility) => void = (warning) =>
    console.warn(warning),
): void {
  const compat = checkNativeHostCompatibility(host);
  if (!compat.compatible) throw nativeHostVersionSkew(host);
  if (compat.drifted) onWarning(formatNativeHostDriftWarning(compat), compat);
}

/** Lifecycle only: stop only after the running host atomically fences its admissions. */
export async function retireIdleNativeHost(root: string, host: HostIdentity): Promise<boolean> {
  // Only the running host can fence admissions and account for launches before their
  // first reservation. A legacy journal census cannot establish quiescence.
  if (!host.supportsRuntimeUpgrade) return false;
  return (await stopNativeHost(root, host, 'admissions')).stopped;
}

/**
 * Lifecycle only: stop a host whose live sessions the caller found idle. The supervisor's
 * cleanup stops each idle runner and confirms it; the next host keeps their journals and
 * reports them for resume. A host that supports it fences admissions and new input first and
 * names any session still busy (sending, compacting, finishing a turn, asked). An older host
 * fences only once every runner has stopped, so the caller's own checks and admission lock
 * are all that stand between its snapshot and the stop.
 */
export function stopIdleSessionsNativeHost(
  root: string,
  host: HostIdentity,
  runners: number,
): Promise<{ stopped: boolean; busy: string[] }> {
  return stopNativeHost(
    root,
    host,
    host.supportsIdleRunnerUpgrade ? 'idle-runners' : 'none',
    nativeIdleStopCleanupMs(runners),
  );
}

/**
 * How long a host's own cleanup may take, and how much longer each live runner adds. Both include
 * the one 5 s census a process tree may repeat.
 */
const NATIVE_HOST_CLEANUP_MS = 15_000;
/** Each runner's cleanup takes a process-tree census and two captures, each allowed 5 s. */
const NATIVE_RUNNER_CLEANUP_MS = 20_000;

/** The cleanup wait for a stop with live runners: the supervisor stops them one by one. */
export function nativeIdleStopCleanupMs(runners: number): number {
  return NATIVE_HOST_CLEANUP_MS + runners * NATIVE_RUNNER_CLEANUP_MS;
}

/**
 * The longest a client waits for a host that is visibly starting: its supervisor holds the
 * host while the host replays every session journal. A node request that may start a host
 * gets this plus a margin from the gateway, so the node never outwaits its caller.
 */
export const NATIVE_HOST_START_TIMEOUT_MS = 50_000;
/**
 * How long a host start may take. A new supervisor writes host.json at once, but its host is
 * ready only after it replays every session journal, which takes many seconds on a node with
 * hundreds of them. So a start waits up to `timeoutMs` while that supervisor is alive, and
 * gives up after `noProgressMs` only when no live supervisor has claimed the host.
 */
export interface NativeHostStartLimits {
  timeoutMs: number;
  noProgressMs: number;
  progressMs: number;
}
export const NATIVE_HOST_START_LIMITS: NativeHostStartLimits = {
  timeoutMs: NATIVE_HOST_START_TIMEOUT_MS,
  noProgressMs: 10_000,
  progressMs: 15_000,
};

/** The gateway's wait for a node request beyond the host start it may include. */
export const NATIVE_NODE_REQUEST_MARGIN_MS = 10_000;
/** The most idle runners an execution node stops when a launch refreshes its host. */
export const NATIVE_NODE_REFRESH_MAX_RUNNERS = 6;
/** A launch to a node may first stop that many idle runners, then start the new host. */
export const NATIVE_NODE_ADMISSION_TIMEOUT_MS =
  NATIVE_HOST_START_TIMEOUT_MS +
  NATIVE_NODE_REQUEST_MARGIN_MS +
  nativeIdleStopCleanupMs(NATIVE_NODE_REFRESH_MAX_RUNNERS);

/**
 * The supervisor's command line ends with the state directory it was started on, spelled as
 * its client resolved it. Another spelling of the same directory, through a symlink, matches.
 */
function startedOn(command: string, root: string): boolean {
  if (command.endsWith(` ${root}`)) return true;
  const real = realpathSync(root);
  // A path may contain spaces: try each suffix that starts an absolute path.
  for (let at = command.indexOf(' /'); at !== -1; at = command.indexOf(' /', at + 1)) {
    const candidate = command.slice(at + 1);
    if (existsSync(candidate) && realpathSync(candidate) === real) return true;
  }
  return false;
}

async function stopNativeHost(
  root: string,
  host: HostIdentity,
  fence: 'admissions' | 'idle-runners' | 'none',
  cleanupMs = NATIVE_HOST_CLEANUP_MS,
): Promise<{ stopped: boolean; busy: string[] }> {
  const unverified = { stopped: false, busy: [] };
  const supervisor = readJson<RecordedProcess>(join(root, 'lock', 'owner.json'));
  const worker = readJson<RecordedProcess>(join(root, 'worker.json'));
  if (
    supervisor.pid !== host.pid ||
    !supervisor.identity ||
    !worker.identity ||
    !recordedProcessAlive(supervisor) ||
    !recordedProcessAlive(worker)
  )
    return unverified;
  const command = execFileSync('ps', ['-p', String(supervisor.pid), '-o', 'command='], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!command.includes('/native/supervisor.') || !startedOn(command, root)) return unverified;
  const current = readJson<HostIdentity>(join(root, 'host.json'));
  if (current.pid !== host.pid || current.token !== host.token) return unverified;

  if (fence !== 'none') {
    const prepared = await requestHost<{ idle: boolean; busy?: string[] }>(host, {
      method: 'prepareUpgrade',
      owner: 'node-runtime-upgrade',
      ...(fence === 'idle-runners' ? { idleRunners: true } : {}),
    });
    if (prepared.idle !== true) return { stopped: false, busy: prepared.busy ?? [] };
  }

  const retireMarker = join(root, NATIVE_HOST_GRACEFUL_RETIRE_FILE);
  durableWrite(retireMarker, { hostPid: worker.pid, supervisorPid: supervisor.pid });
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        watcher.close();
        if (error !== undefined) reject(error);
        else resolve();
      };
      const check = () => {
        try {
          if (existsSync(join(root, 'lock'))) return;
          const cleanup = readJson<{ state: string; hostPid: number }>(join(root, 'cleanup.json'));
          if (cleanup.state !== 'complete' || cleanup.hostPid !== worker.pid)
            throw new Error('Native host cleanup is unconfirmed; no replacement was started');
          finish();
        } catch (error) {
          finish(error);
        }
      };
      // Lock removal and cleanup.json publication both change direct children of root.
      const watcher = watch(root, check);
      const timeout = setTimeout(() => {
        check();
        if (!settled)
          finish(new Error('Native host cleanup timed out; no replacement was started'));
      }, cleanupMs);
      watcher.once('error', finish);
      try {
        process.kill(supervisor.pid, 'SIGTERM');
        check();
      } catch (error) {
        finish(error);
      }
    });
    if (recordedProcessAlive(worker))
      throw new Error('Native host cleanup is unconfirmed; previous host is still alive');
  } catch (error) {
    rmSync(retireMarker, { force: true });
    throw error;
  }
  return { stopped: true, busy: [] };
}
