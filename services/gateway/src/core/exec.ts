// core/exec.ts — Local/remote command execution
// TypeScript port of lib/slot-common.sh: is_local, run_on, remote
// Uses node-rpc.ts for remote execution via connected nodes.
import { type ChildProcess, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createNodeExecCloseout, type ExecResult, observeNodeExecAbort } from '@farmslot/protocol';
import { assertNoLinkOnlySsh } from '@farmslot/protocol/node/slot-by-repo';
import { spawnWithStdin } from '@farmslot/protocol/node/spawn-with-stdin';
import { currentProjectSources, sourceExecutionEnvironment } from '@farmslot/slot-config';

import { commandIncludesFarmPath, currentFarmPaths } from '../fleet/farm-paths.js';
import { type ConnectedNode, getNode } from '../fleet/machine-registry.js';
import { usesNodeLink } from '../fleet/node-link-policy.js';
import { nodeExec, nodeExecArgv } from '../fleet/node-rpc.js';
import { pendingDeliveryTimeoutResult } from '../node-support/delivery-wait.js';
import { executionKind, measureManagedOperation } from '../observability/performance.js';

import { androidEmulatorDirs, androidPlatformToolsDirs, resolveAdbBinary } from './adb-path.js';
import { assertCleanupCurrent, cleanupSignal, trackCleanupCommand } from './cleanup-scope.js';
import type { SlotVars } from './config.js';
import type { ExecOptions } from './exec-options.js';
import { currentSlotCommandExecutor, slotCommandCwd } from './exec-scope.js';
import { lazyImport } from './lazy-import.js';
import { isLocal } from './locality.js';

export type { ExecResult };

// These modules execute through this one, so they are not static imports.
const loadSourcesRuntime = lazyImport(() => import('../sources/runtime.js'));
const loadRemoteCommand = lazyImport(() => import('../node-support/remote-command.js'));
const loadNodeLinkProcess = lazyImport(() => import('../fleet/node-link-process.js'));

// Put asdf shims first in PATH so .tool-versions in cwd is respected.
// Strip FORCE_COLOR (inherited from concurrently/yarn dev wrapping the gateway).
// node `--print` honours FORCE_COLOR even when stdout is a pipe, wrapping output
// in ANSI escapes. That breaks shell scripts that match command output verbatim —
// notably the example-mobile VisionCamera podspec, which uses `node --print
// "require.resolve(...)"` and compares `output.strip == "undefined"`. With colour
// codes the strip fails, File.dirname returns ".", and pod install gets convinced
// FrameProcessors is enabled and dies looking for an unavailable pod spec. We
// drop FORCE_COLOR for ALL gateway-spawned shells; if a future caller explicitly
// needs colour they can set it back per-call (no current caller does).
const { FORCE_COLOR: _droppedForceColor, ...PROCESS_ENV_NO_FORCE_COLOR } = process.env;
void _droppedForceColor;

export { androidPlatformToolsDirs, resolveAdbBinary };

export function buildLocalCommandPath(
  basePath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    entries.push(dir);
  };

  add(path.join(homeDir, '.asdf', 'shims'));
  for (const dir of (basePath ?? '').split(path.delimiter)) add(dir);
  for (const dir of androidPlatformToolsDirs(env, homeDir)) add(dir);
  for (const dir of androidEmulatorDirs(env, homeDir)) add(dir);
  return entries.join(path.delimiter);
}

const LOCAL_ENV = {
  ...PROCESS_ENV_NO_FORCE_COLOR,
  PATH: buildLocalCommandPath(PROCESS_ENV_NO_FORCE_COLOR.PATH, PROCESS_ENV_NO_FORCE_COLOR),
  FARMSLOT_NODE_BIN: process.execPath,
};

/** In-process task libraries inherit the same boot-time environment as local commands. */
export function localCommandEnvironment(): NodeJS.ProcessEnv {
  const paths = currentFarmPaths('gateway');
  const sdkLookupEnv: NodeJS.ProcessEnv = {
    ...LOCAL_ENV,
    ...(process.env.ANDROID_HOME ? { ANDROID_HOME: process.env.ANDROID_HOME } : {}),
    ...(process.env.ANDROID_SDK_ROOT ? { ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT } : {}),
  };
  return {
    ...LOCAL_ENV,
    PATH: buildLocalCommandPath(LOCAL_ENV.PATH, sdkLookupEnv),
    FARMSLOT_HOME: paths.home,
    FARMSLOT_POOL_DIR: paths.pool,
    FARMSLOT_PROJECTS_DIR: paths.projects,
  };
}

export { isLocal } from './locality.js';

/**
 * Whether a slot's files can be read in-process instead of through a shell: the routing
 * `execOnSlot` would give a command to this machine is a plain local shell, with no workspace
 * owner or project sources that must vet each command.
 */
export function slotFilesReadInProcess(slotVars: Pick<SlotVars, 'host' | 'machine'>): boolean {
  assertCleanupCurrent();
  return (
    !currentSlotCommandExecutor() &&
    !currentProjectSources() &&
    isLocal(slotVars.host, slotVars.machine) &&
    !usesNodeLink(slotVars.machine)
  );
}

/** A remote slot machine with no connected node: commands sent to it now fail. */
export function isDisconnectedRemote(vars: Pick<SlotVars, 'host' | 'machine'>): boolean {
  return (
    (!isLocal(vars.host, vars.machine) || usesNodeLink(vars.machine)) && !getNode(vars.machine)
  );
}

// ─── ExecOptions ───

/**
 * Exit status reported when a command exhausts its `timeout` budget.
 *
 * Callers that must tell "the probe ran out of time" from "the probe answered"
 * branch on this rather than on the timeout sentence appended to stderr.
 */
export const EXEC_TIMEOUT_EXIT_CODE = 124;

export type { ExecOptions } from './exec-options.js';

// ─── Process groups ───

/**
 * A process that owns every local command it starts: the gateway-background process, whose
 * commands must not outlive it. Each command gets its own process group and is handed to
 * `started`, so the owner can kill the group of any command that has not exited when it exits.
 * A watchdog (COMMAND_WATCHDOG) kills those groups if the owner dies outright.
 */
export interface LocalCommandOwner {
  started(command: ChildProcess): void;
  /** False starts no watchdog: tests prove the owner's own cleanup without one. */
  watchdog?: boolean;
}
let localCommandOwner: LocalCommandOwner | undefined;
let commandWatchdog: ChildProcess | undefined;

/**
 * One POSIX sh per owner (dash on Linux), in its own process group, reading `+<pid>` when a
 * command starts and `-<pid>` when it exits from a pipe that only the owner holds open. When the
 * pipe closes, the owner is gone however it died: the watchdog SIGKILLs the group of each command
 * still registered whose leader is alive, then exits. `read`, `case` and `kill` are builtins, so
 * commands start no extra process and nothing polls.
 * - Each command is its group's leader (detached spawn), so its pid names its group, and the
 *   group id is not reused while the leader lives: an exited leader is either unregistered or,
 *   unreaped, still holds its pid.
 * - Like the per-command guard it replaces, it kills only groups whose leader is still running;
 *   descendants left by a command that already exited are not its concern.
 * - Its cwd is /, its stdout and stderr are /dev/null, and group signals to commands never reach it.
 * - Residual windows, both microseconds wide: a command runs between its spawn and its `+<pid>`
 *   write (registerCommand), and after the owner dies a leader that exits and is reaped could in
 *   principle have its pid reused before the kill loop runs. The per-command guard it replaces
 *   had the matching caveat for a reused owner pid.
 */
export const COMMAND_WATCHDOG =
  's=" "; while IFS= read -r l; do case $l in +*) s="$s${l#+} ";; -*) p=${l#-}; case $s in *" $p "*) s="${s%% $p *} ${s#* $p }";; esac;; esac; done; for p in $s; do kill -0 "$p" 2>/dev/null && kill -s KILL -- "-$p" 2>/dev/null; done; exit 0';

/** Pids of running owned commands; re-registered with a replacement watchdog. */
const watchedCommands = new Set<number>();

export function ownLocalCommands(owner: LocalCommandOwner | undefined): void {
  localCommandOwner = owner;
  const previous = commandWatchdog;
  commandWatchdog = undefined;
  previous?.stdin?.end();
  watchedCommands.clear();
  if (owner && owner.watchdog !== false) startCommandWatchdog();
}

function startCommandWatchdog(): void {
  const watchdog = spawn('/bin/sh', ['-c', COMMAND_WATCHDOG], {
    cwd: '/',
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
  });
  watchdog.unref();
  // The pipe must not keep the owner's event loop alive; its write end closes when the owner exits.
  if (watchdog.stdin instanceof Socket) watchdog.stdin.unref();
  // A write to a watchdog that has died fails with EPIPE; its exit below replaces it.
  watchdog.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  // A watchdog that dies while its owner runs is replaced, and every running command is
  // registered again: outright-death cleanup never silently lapses.
  watchdog.once('exit', (code, signal) => {
    if (commandWatchdog !== watchdog) return;
    console.warn(`[exec] command watchdog exited (${signal ?? code}); starting a new one`);
    startCommandWatchdog();
    for (const pid of watchedCommands) registerCommand(`+${pid}`);
  });
  commandWatchdog = watchdog;
}

/**
 * One line to the watchdog. With nothing queued, a pipe write reaches the kernel within this
 * call, so a command is registered before the owner runs anything else. A queued line would live
 * only in the owner's memory until the pipe drains; that is reported, as it reopens the window in
 * which an outright death could leak the command.
 */
function registerCommand(line: string): void {
  const stdin = commandWatchdog?.stdin;
  if (!stdin?.writable) return;
  stdin.write(`${line}\n`);
  if (stdin.writableLength > 0)
    console.warn('[exec] command watchdog registration is queued behind a full pipe');
}

/** Registers a started command with the watchdog until it exits. */
function watchCommand(command: ChildProcess): void {
  const pid = command.pid;
  if (!commandWatchdog || pid === undefined) return;
  watchedCommands.add(pid);
  registerCommand(`+${pid}`);
  command.once('exit', () => {
    watchedCommands.delete(pid);
    registerCommand(`-${pid}`);
  });
}

/** Signals every process in a command's group; false when none is left (ESRCH). */
export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    // The group's processes have all exited: there is nothing left to signal.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

// Run a command locally via child_process.spawn.
// When onOutput is provided, invokes it per chunk (streaming).
export function execLocal(cmd: string, opts?: ExecOptions): Promise<ExecResult> {
  return execSpawn('bash', ['-c', cmd], opts);
}

export function execFileArgv(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
  if (argv.length === 0) throw new Error('exec argv must contain at least one element');
  return execSpawn(argv[0], argv.slice(1), opts);
}

async function execSpawn(
  executable: string,
  argv: string[],
  opts?: ExecOptions,
): Promise<ExecResult> {
  assertNoLinkOnlySsh(argv);
  assertCleanupCurrent();
  opts = { ...opts, signal: cleanupSignal(opts?.signal) };
  if (opts?.signal?.aborted)
    return Promise.resolve({
      stdout: '',
      stderr: 'Command cancelled before execution.',
      exitCode: 130,
    });
  return measureManagedOperation('exec', executionKind(executable, argv), () =>
    spawnLocalProcess(executable, argv, opts),
  );
}

function spawnLocalProcess(
  executable: string,
  argv: string[],
  opts?: ExecOptions,
): Promise<ExecResult> {
  return trackCleanupCommand(
    new Promise((resolve) => {
      const owner = localCommandOwner;
      const useProcessGroup = owner !== undefined || opts?.signal != null || opts?.timeout != null;
      const env = opts?.env
        ? { ...localCommandEnvironment(), ...opts.env }
        : localCommandEnvironment();
      const proc = spawnWithStdin(
        executable,
        argv,
        { cwd: opts?.cwd, env, detached: useProcessGroup },
        opts?.stdin,
      );
      if (opts?.onSpawn) proc.once('spawn', opts.onSpawn);
      if (proc.pid !== undefined && owner) {
        owner.started(proc);
        watchCommand(proc);
      }

      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let maxBufferExceeded = false;
      let timedOut = false;
      let aborted = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

      const group = useProcessGroup ? proc.pid : undefined;

      const killProcessTree = (sig: NodeJS.Signals) => {
        if (group !== undefined) {
          let groupError: string;
          try {
            if (signalProcessGroup(group, sig)) return;
            groupError = 'no process left in the group';
          } catch (error) {
            groupError = (error as Error).message;
          }
          try {
            proc.kill(sig);
            return;
          } catch (processError) {
            console.warn(
              `[execSpawn] ${sig} after process exit: group=${groupError}; process=${(processError as Error).message}`,
            );
            return;
          }
        }
        proc.kill(sig);
      };
      const closeout = createNodeExecCloseout(killProcessTree, opts?.closeoutTimeoutMs);
      const terminateWithEscalation = closeout.terminate;
      const appendOutput = (stream: 'stdout' | 'stderr', data: Buffer) => {
        const next = outputBytes + data.byteLength;
        let chunk = data;
        if (opts?.maxBuffer != null && next > opts.maxBuffer) {
          const remaining = Math.max(0, opts.maxBuffer - outputBytes);
          chunk = remaining > 0 ? data.subarray(0, remaining) : Buffer.alloc(0);
          outputBytes = opts.maxBuffer;
          if (!maxBufferExceeded) {
            maxBufferExceeded = true;
            stderr += `\nmaxBuffer exceeded after ${next} bytes`;
            terminateWithEscalation();
          }
        } else {
          outputBytes = next;
        }
        if (chunk.byteLength === 0) return;
        const text = chunk.toString();
        if (stream === 'stdout') stdout += text;
        else stderr += text;
        opts?.onOutput?.(stream, text);
      };
      let stdoutEnded = false;
      let stderrEnded = false;
      let processClosed = false;
      let resolved = false;
      let exitCode = 1;
      const tryResolve = () => {
        if (resolved || !processClosed || !stdoutEnded || !stderrEnded) return;
        resolved = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        closeout.dispose();
        resolve({
          stdout,
          stderr,
          exitCode: timedOut
            ? EXEC_TIMEOUT_EXIT_CODE
            : aborted
              ? 130
              : maxBufferExceeded
                ? 1
                : exitCode,
        });
      };
      const closeStream = (stream: 'stdout' | 'stderr') => {
        if (stream === 'stdout') stdoutEnded = true;
        else stderrEnded = true;
        tryResolve();
      };
      proc.stdout.on('data', (data: Buffer) => appendOutput('stdout', data));
      proc.stdout.on('end', () => closeStream('stdout'));
      proc.stdout.on('close', () => closeStream('stdout'));
      proc.stdout.on('error', (err) => {
        stderr += `\nstdout stream error: ${err.message}`;
        closeStream('stdout');
      });
      proc.stderr.on('data', (data: Buffer) => appendOutput('stderr', data));
      proc.stderr.on('end', () => closeStream('stderr'));
      proc.stderr.on('close', () => closeStream('stderr'));
      proc.stderr.on('error', (err) => {
        stderr += `\nstderr stream error: ${err.message}`;
        closeStream('stderr');
      });
      proc.on('close', (code) => {
        exitCode = code ?? 1;
        processClosed = true;
        tryResolve();
      });
      proc.on('error', (err) => {
        resolved = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        closeout.dispose();
        resolve({ stdout, stderr: `${stderr}\nspawn error: ${err.message}`, exitCode: 1 });
      });
      if (opts?.timeout != null) {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          stderr += `\ncommand timed out after ${opts.timeout}ms`;
          terminateWithEscalation();
        }, opts.timeout);
        timeoutTimer.unref();
      }
      const stopObservingAbort = observeNodeExecAbort(opts?.signal, () => {
        aborted = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        terminateWithEscalation();
      });
      proc.on('close', stopObservingAbort);
    }),
  );
}

export interface ExecOnSlotOptions extends ExecOptions {
  /** Reports a successful local spawn or an accepted transport write. */
  onDispatch?: (node: ConnectedNode | undefined) => void;
  /** Read-only probes may deliver a bundle without selecting it for the slot. */
  selectNodeSupport?: boolean;
  /** Additional discovered node roots eligible for support-bundle remapping. */
  extraFarmRoots?: readonly string[];
  /** Optional caller-supplied durable node-link command identity for write fencing. */
  commandId?: string;
  /** Override the extra node-link admission/queueing headroom beyond `timeout`. */
  admissionGraceMs?: number;
  nodeLinkLane?: 'control' | 'normal';
  /** `ephemeral`: a tmux read whose outcome needs no durable receipt (`NodeLinkInvocation.mode`). */
  nodeLinkMode?: 'durable' | 'ephemeral';
  environment?: 'service' | 'login';
}

/** The slot's commands run in the gateway's own process environment, not a node service's. */
export function runsInGatewayProcess(slotVars: SlotVars): boolean {
  return isLocal(slotVars.host, slotVars.machine) && !usesNodeLink(slotVars.machine);
}

// ─── execOnSlot ───
// Run a command on the slot's host — locally or via agent-rpc.
// Accepts string 3rd arg (cwd) for backward compat, or options object.

export async function execOnSlot(
  slotVars: SlotVars,
  cmd: string,
  optsOrCwd?: string | ExecOnSlotOptions,
): Promise<ExecResult> {
  assertCleanupCurrent();
  const opts: ExecOnSlotOptions =
    typeof optsOrCwd === 'string' ? { cwd: optsOrCwd } : (optsOrCwd ?? {});
  const scoped = currentSlotCommandExecutor();
  if (scoped) {
    // The workspace owner supplies the complete execution contract, including authority
    // rechecks. Never route any nested receipt or input through the ordinary slot broker.
    return trackCleanupCommand(
      scoped(slotVars, cmd, {
        ...opts,
        cwd: slotCommandCwd(slotVars, opts.cwd),
        signal: cleanupSignal(opts.signal),
      }),
    );
  }
  const cwd = slotCommandCwd(slotVars, opts.cwd);
  const signal = cleanupSignal(opts.signal);
  const sources = currentProjectSources();
  if (sources) {
    const execution = sources.execution ?? sources.materialization;
    const { verifyExecutionSources } = await loadSourcesRuntime();
    await verifyExecutionSources(slotVars.machine, execution);
    const env = sourceExecutionEnvironment(sources);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    cmd = `${Object.entries(env)
      .map(([key, value]) => `export ${key}=${quote(value)};`)
      .join(' ')} ${cmd}`;
  }

  if (runsInGatewayProcess(slotVars)) {
    return execLocal(cmd, {
      cwd,
      stdin: opts.stdin,
      timeout: opts.timeout,
      onOutput: opts.onOutput,
      onSpawn: opts.onDispatch ? () => opts.onDispatch?.(undefined) : undefined,
      signal,
      closeoutTimeoutMs: opts.closeoutTimeoutMs,
      maxBuffer: opts.maxBuffer,
    });
  }
  // Every remote command that calls a farm script runs it from the support
  // bundle matching this gateway's config, never from the node's last deploy
  // (ledger F15). Loaded lazily: node-support itself executes through here.
  const timeout = opts.timeout;
  if (commandIncludesFarmPath(cmd, slotVars, opts.extraFarmRoots)) {
    const { NodeSupportPendingError, resolveRemoteFarmCommand } = await loadRemoteCommand();
    try {
      cmd = await resolveRemoteFarmCommand(slotVars, cmd, {
        budgetMs: timeout,
        selectSlot: opts.selectNodeSupport,
        extraRoots: opts.extraFarmRoots,
      });
    } catch (error) {
      // Bounded probes time out instead of waiting out a first bundle delivery.
      if (!(error instanceof NodeSupportPendingError)) throw error;
      return pendingDeliveryTimeoutResult(EXEC_TIMEOUT_EXIT_CODE, error);
    }
  }
  // The link saves each command's input to disk, so private stdin takes the direct exec request.
  if (usesNodeLink(slotVars.machine) && opts.stdin === undefined) {
    const { execThroughNodeLink } = await loadNodeLinkProcess();
    const shell =
      slotVars.osType === 'darwin' || slotVars.osType === 'macos' ? '/bin/zsh' : '/bin/bash';
    const args = shell === '/bin/zsh' ? ['-f', '-c'] : ['--noprofile', '--norc', '-c'];
    return execThroughNodeLink(slotVars, [shell, ...args, cmd], { ...opts, cwd, signal }, 'login');
  }
  // The timeout belongs to the command after its support bundle is ready,
  // just as execLocal starts its timer at spawn. Resolution has its own bounded delivery wait.
  assertCleanupCurrent();
  return trackCleanupCommand(
    nodeExec(slotVars.machine, cmd, cwd, {
      stdin: opts.stdin,
      timeout,
      onOutput: opts.onOutput,
      onDispatch: opts.onDispatch,
      maxBuffer: opts.maxBuffer,
      noRetry: opts.noRetry,
      signal,
      closeoutTimeoutMs: opts.closeoutTimeoutMs,
    }),
  );
}

export async function execArgvOnSlot(
  slotVars: SlotVars,
  argv: string[],
  opts: ExecOnSlotOptions = {},
): Promise<ExecResult> {
  assertCleanupCurrent();
  const signal = cleanupSignal(opts.signal);
  const cwd = slotCommandCwd(slotVars, opts.cwd);
  if (runsInGatewayProcess(slotVars)) {
    return execFileArgv(argv, { ...opts, cwd, signal });
  }
  if (usesNodeLink(slotVars.machine)) {
    const { execThroughNodeLink } = await loadNodeLinkProcess();
    return execThroughNodeLink(
      slotVars,
      argv,
      { ...opts, cwd, signal },
      opts.environment ?? 'service',
    );
  }
  return trackCleanupCommand(
    nodeExecArgv(slotVars.machine, argv, cwd, {
      timeout: opts.timeout,
      onOutput: opts.onOutput,
      maxBuffer: opts.maxBuffer,
      noRetry: opts.noRetry,
      signal,
      closeoutTimeoutMs: opts.closeoutTimeoutMs,
    }),
  );
}
