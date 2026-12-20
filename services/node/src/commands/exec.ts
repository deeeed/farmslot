import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

import {
  createNodeExecCloseout,
  type ExecResult,
  type NodeExecParams,
  observeNodeExecAbort,
} from '@farmslot/protocol';
import { currentFarmPaths, legacyCliBinDirs } from '@farmslot/protocol/node/farm-paths';
import { spawnWithStdin } from '@farmslot/protocol/node/spawn-with-stdin';

import { androidEmulatorDirs, androidPlatformToolsDirs } from './adb-path.js';

export type { ExecResult };

export type OutputCallback = (
  stream: 'stdout' | 'stderr',
  data: string,
  signal: AbortSignal,
) => void | Promise<void>;

// Resolve the operator's exported login environment once, then reuse it for
// every command. Resource health probes run frequently; starting each command
// as a login shell repeatedly sources expensive dotfiles and can overwhelm the
// machine. Restart the node after changing shell-managed environment/toolchains.
const IS_DARWIN = platform() === 'darwin';
const SHELL = IS_DARWIN ? 'zsh' : 'bash';
const NON_LOGIN_SHELL_ARGS = IS_DARWIN ? ['-f', '-c'] : ['--noprofile', '--norc', '-c'];

// Guarantee system binaries (lsof, ps, sw_vers, ...) stay reachable even when
// an operator's login dotfile hard-overwrites PATH. We append after login init
// so user-preferred toolchains (asdf/homebrew/nvm) still win on ties.
const SYSTEM_PATH_FALLBACK = '/usr/sbin:/usr/bin:/sbin:/bin';

const LOGIN_ENV_MARKER = 'FARMSLOT_LOGIN_ENV_BEGIN';
export const SHELL_BOOKKEEPING_ENV: ReadonlySet<string> = new Set(['SHLVL', 'PWD', 'OLDPWD', '_']);
let loginEnvironmentPromise: Promise<NodeJS.ProcessEnv> | undefined;

/**
 * Keep user CLI directories (~/.local/bin, ~/.npm-global/bin), inherited service
 * PATH entries, and core system paths reachable even when /etc/profile or a
 * login dotfile hard-overwrites PATH. Login entries stay first so user-preferred
 * toolchains still win on ties.
 */
export function mergeLoginPath(
  loginPath: string | undefined,
  servicePath: string | undefined,
  userHome = homedir(),
  sdkEnv: NodeJS.ProcessEnv = process.env,
): string {
  const entries: string[] = [];
  const append = (value: string | undefined) => {
    for (const entry of (value ?? '').split(path.delimiter)) {
      if (entry && !entries.includes(entry)) entries.push(entry);
    }
  };
  append(loginPath);
  for (const cliDir of legacyCliBinDirs(userHome)) append(cliDir);
  append(servicePath);
  for (const sdkDir of androidPlatformToolsDirs(sdkEnv, userHome)) append(sdkDir);
  for (const sdkDir of androidEmulatorDirs(sdkEnv, userHome)) append(sdkDir);
  append(SYSTEM_PATH_FALLBACK);
  return entries.join(path.delimiter);
}

export function probeLoginEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  shell = SHELL,
): Promise<NodeJS.ProcessEnv> {
  const fallback = (): NodeJS.ProcessEnv => ({
    ...baseEnv,
    PATH: mergeLoginPath(baseEnv.PATH, undefined, baseEnv.HOME || homedir(), baseEnv),
  });
  return new Promise((resolve) => {
    const proc = spawn(shell, ['-lc', `printf '\\0${LOGIN_ENV_MARKER}\\0'; env -0`], {
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    // Profiles sometimes print diagnostics. Drain stderr so a noisy profile
    // cannot fill the pipe and deadlock this one-time initialization probe.
    proc.stderr.resume();
    proc.on('close', (code) => {
      if (code !== 0) {
        resolve(fallback());
        return;
      }
      const fields = Buffer.concat(stdoutChunks).toString().split('\0');
      const markerIndex = fields.lastIndexOf(LOGIN_ENV_MARKER);
      if (markerIndex < 0) {
        resolve(fallback());
        return;
      }
      const loginEnvironment: NodeJS.ProcessEnv = {};
      for (const field of fields.slice(markerIndex + 1)) {
        const separator = field.indexOf('=');
        if (separator <= 0) continue;
        const name = field.slice(0, separator);
        if (SHELL_BOOKKEEPING_ENV.has(name)) continue;
        loginEnvironment[name] = field.slice(separator + 1);
      }
      const userHome = loginEnvironment.HOME || baseEnv.HOME || homedir();
      resolve({
        ...loginEnvironment,
        PATH: mergeLoginPath(loginEnvironment.PATH, baseEnv.PATH, userHome, {
          ...baseEnv,
          ...loginEnvironment,
        }),
      });
    });
    proc.on('error', () => {
      // Falling back to the inherited environment is correct when the login
      // shell itself cannot start; the fixed suffix keeps core tools reachable.
      resolve(fallback());
    });
  });
}

export function resolveLoginEnvironment(): Promise<NodeJS.ProcessEnv> {
  loginEnvironmentPromise ??= probeLoginEnvironment();
  return loginEnvironmentPromise;
}

export async function resolveLoginPath(): Promise<string> {
  return (await resolveLoginEnvironment()).PATH ?? SYSTEM_PATH_FALLBACK;
}

/** The standalone deployment flattens services/node into its install root. */
export function resolveExecPoolDir(
  moduleUrl = import.meta.url,
  configured = process.env.FARMSLOT_POOL_DIR,
): string {
  return resolveExecFarmPaths(moduleUrl, configured).pool;
}

function resolveExecFarmPaths(
  moduleUrl = import.meta.url,
  configured = process.env.FARMSLOT_POOL_DIR,
) {
  const nodeRoot = fileURLToPath(new URL('../../', moduleUrl));
  const metadata = JSON.parse(readFileSync(path.join(nodeRoot, 'package.json'), 'utf8'));
  const root = metadata.name === '@farmslot/node' ? path.resolve(nodeRoot, '../..') : nodeRoot;
  return currentFarmPaths('node', { ...process.env, FARMSLOT_POOL_DIR: configured }, root);
}

function applyFarmPathsEnv(env: NodeJS.ProcessEnv): void {
  const paths = resolveExecFarmPaths();
  env.FARMSLOT_HOME = paths.home;
  if (paths.layout === 2) env.FARMSLOT_CONFIG_DIR = paths.config;
  env.FARMSLOT_POOL_DIR = paths.pool;
  env.FARMSLOT_PROJECTS_DIR = paths.projects;
  env.FARMSLOT_NODE_BIN = process.execPath;
}

export async function exec(
  params: NodeExecParams,
  onOutput?: OutputCallback,
  signal?: AbortSignal,
): Promise<ExecResult> {
  if (params.requestScoped && !signal)
    throw new Error('Scoped execution requires a request owner.');
  const cancelled = (): ExecResult => ({
    stdout: '',
    stderr: 'Command cancelled before execution.',
    exitCode: 130,
  });
  if (signal?.aborted) return cancelled();
  const { cwd, timeout, maxBuffer } = params;
  const { FORCE_COLOR: _droppedForceColor, ...envNoForceColor } = process.env;
  void _droppedForceColor;
  const argvMode = 'argv' in params && params.argv !== undefined;
  if (argvMode && params.argv.length === 0) {
    throw new Error('exec argv must contain at least one element');
  }
  const loginEnvironment = await resolveLoginEnvironment();
  if (signal?.aborted) return cancelled();
  const { FORCE_COLOR: _droppedLoginForceColor, ...loginEnvNoForceColor } = loginEnvironment;
  void _droppedLoginForceColor;
  const loginExports = !argvMode || params.environment === 'login';
  const env: NodeJS.ProcessEnv = !loginExports
    ? { ...envNoForceColor, PATH: loginEnvironment.PATH }
    : { ...envNoForceColor, ...loginEnvNoForceColor, PATH: loginEnvironment.PATH };
  if (loginExports) {
    for (const name of SHELL_BOOKKEEPING_ENV) delete env[name];
  }
  // The daemon owns the instance, including commands launched from login shells.
  applyFarmPathsEnv(env);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let outputBytes = 0;
    let maxBufferExceeded = false;
    let timedOut = false;
    let aborted = false;
    const ownsGroup = timeout != null || signal != null;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    // Drop FORCE_COLOR so child shells/tools don't emit ANSI escapes when stdout
    // is a pipe. Critical for shell scripts that match command output verbatim —
    // example-mobile's VisionCamera podspec uses `node --print "require.resolve(...)"`
    // and compares the trimmed result to the literal "undefined"; with FORCE_COLOR
    // set the comparison fails, File.dirname returns ".", and pod install dies
    // looking for an unavailable react-native-worklets-core spec. Mirrors the
    // gateway-side fix in core/exec.ts.
    const executable = argvMode ? params.argv[0] : SHELL;
    const spawnArgs = argvMode ? params.argv.slice(1) : [...NON_LOGIN_SHELL_ARGS, params.cmd];
    const proc = spawnWithStdin(
      executable,
      spawnArgs,
      { cwd: cwd ?? process.cwd(), env, detached: ownsGroup },
      params.stdin,
    );

    const killProcessTree = (sig: NodeJS.Signals) => {
      if (ownsGroup && proc.pid) {
        try {
          process.kill(-proc.pid, sig);
          return;
        } catch (groupError) {
          try {
            proc.kill(sig);
            return;
          } catch (processError) {
            console.warn(
              `[node.exec] ${sig} after process exit: group=${(groupError as Error).message}; process=${(processError as Error).message}`,
            );
            return;
          }
        }
      }
      proc.kill(sig);
    };

    const closeout = createNodeExecCloseout(killProcessTree, params.closeoutTimeoutMs, () => {
      stderr += '\ncommand required forced termination before closeout completed';
    });
    const outputAbort = new AbortController();
    const terminateWithEscalation = () => {
      outputAbort.abort();
      proc.stdout.resume();
      proc.stderr.resume();
      closeout.terminate();
    };

    const decoders = {
      stdout: new StringDecoder('utf8'),
      stderr: new StringDecoder('utf8'),
    };
    const pendingByStream = { stdout: 0, stderr: 0 };
    const deliverText = (stream: 'stdout' | 'stderr', text: string) => {
      if (!text) return;
      if (stream === 'stdout') stdout += text;
      else stderr += text;
      try {
        const delivery = outputAbort.signal.aborted
          ? undefined
          : onOutput?.(stream, text, outputAbort.signal);
        if (delivery) {
          const readable = stream === 'stdout' ? proc.stdout : proc.stderr;
          readable.pause();
          pendingByStream[stream]++;
          void delivery.then(
            () => {
              pendingByStream[stream]--;
              if (pendingByStream[stream] === 0) readable.resume();
              tryResolve();
            },
            (error: unknown) => {
              if (!outputAbort.signal.aborted && !resolved) {
                stderr += `\noutput delivery failed: ${error instanceof Error ? error.message : String(error)}`;
                terminateWithEscalation();
              }
              pendingByStream[stream]--;
              if (pendingByStream[stream] === 0) readable.resume();
              tryResolve();
            },
          );
        }
      } catch (error) {
        stderr += `\noutput delivery failed: ${error instanceof Error ? error.message : String(error)}`;
        terminateWithEscalation();
      }
    };
    const appendOutput = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const nextOutputBytes = outputBytes + chunk.byteLength;
      let keptChunk = chunk;
      if (maxBuffer != null && nextOutputBytes > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - outputBytes);
        keptChunk = remaining > 0 ? chunk.subarray(0, remaining) : Buffer.alloc(0);
        outputBytes = maxBuffer;
        if (!maxBufferExceeded) {
          maxBufferExceeded = true;
          stderr += `\nmaxBuffer exceeded after ${nextOutputBytes} bytes`;
          terminateWithEscalation();
        }
      } else {
        outputBytes = nextOutputBytes;
      }
      if (keptChunk.byteLength === 0) return;
      deliverText(stream, decoders[stream].write(keptChunk));
    };

    let stdoutEnded = false;
    let stderrEnded = false;
    let processClosed = false;
    let resolved = false;
    let exitCode = 1;

    const tryResolve = () => {
      if (
        resolved ||
        !processClosed ||
        !stdoutEnded ||
        !stderrEnded ||
        pendingByStream.stdout > 0 ||
        pendingByStream.stderr > 0
      )
        return;
      resolved = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      closeout.dispose();
      stopObservingAbort();
      resolve({
        stdout,
        stderr,
        exitCode: timedOut ? 124 : aborted ? 130 : maxBufferExceeded ? 1 : exitCode,
      });
    };

    const markStreamClosed = (stream: 'stdout' | 'stderr') => {
      const flushed = decoders[stream].end();
      if (flushed) deliverText(stream, flushed);
      if (stream === 'stdout') stdoutEnded = true;
      else stderrEnded = true;
      tryResolve();
    };

    proc.stdout.on('data', (chunk: Buffer) => appendOutput('stdout', chunk));
    proc.stdout.on('end', () => markStreamClosed('stdout'));
    proc.stdout.on('close', () => markStreamClosed('stdout'));
    proc.stdout.on('error', (err) => {
      stderr += `\nstdout stream error: ${err.message}`;
      markStreamClosed('stdout');
    });

    proc.stderr.on('data', (chunk: Buffer) => appendOutput('stderr', chunk));
    proc.stderr.on('end', () => markStreamClosed('stderr'));
    proc.stderr.on('close', () => markStreamClosed('stderr'));
    proc.stderr.on('error', (err) => {
      stderr += `\nstderr stream error: ${err.message}`;
      markStreamClosed('stderr');
    });

    proc.on('close', (code) => {
      exitCode = code ?? 1;
      processClosed = true;
      tryResolve();
    });

    proc.on('error', (err) => {
      resolved = true;
      stopObservingAbort();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      closeout.dispose();
      const { code } = err as NodeJS.ErrnoException;
      resolve({
        stdout,
        stderr: stderr + `\nspawn error: ${err.message}`,
        exitCode: 1,
        ...(code ? { spawnErrorCode: code } : {}),
      });
    });

    const onAbort = () => {
      aborted = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      terminateWithEscalation();
    };
    if (timeout != null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        stderr += `\ncommand timed out after ${timeout}ms`;
        terminateWithEscalation();
      }, timeout);
      timeoutTimer.unref();
    }
    const stopObservingAbort = observeNodeExecAbort(signal, onAbort);
  });
}
