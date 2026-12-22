import { execFile } from 'node:child_process';
import { constants, readlinkSync, type Stats } from 'node:fs';
import { access, lstat, mkdir, readdir, readlink, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { NativeRunnerAuthError } from './auth-error.js';
import type { NativeWorkerBlindBoundary } from './blind-launch.js';
import type { NativeProcessSandbox } from './review-sandbox.js';

const SANDBOX = '/usr/bin/sandbox-exec';
/** blind-git.py worker_temp allocates exactly this. */
const TEMPORARY = /^\/private\/tmp\/fs-blind-[a-z0-9_]+$/;
const PROBE_TIMEOUT_MS = 10_000;

/** Values this launch derives from the capsule; a host value under these names is never used. */
const BOUNDARY_MARKERS = [
  'FARMSLOT_BLIND_TRIAL',
  'FARMSLOT_BLIND_SEATBELT',
  'FARMSLOT_BLIND_CDP_PORT',
  'FARMSLOT_BLIND_BROKER_DIR',
  'CAPTURE_HELPER_PATH',
  'CAPTURE_HELPER_SOCKET',
  'TMPPREFIX',
];

export interface PreparedBlindBoundary {
  /** The worker's whole environment. Apply it last: it also puts the recording stand-ins first. */
  environment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  processSandbox?: NativeProcessSandbox;
}

const refuse = (reason: string, cause?: unknown): never => {
  throw new Error(`Blind trial worker cannot start: ${reason}`, cause ? { cause } : undefined);
};

async function ownedEntry(path: string, what: string): Promise<Stats> {
  let entry: Stats;
  try {
    entry = await lstat(path);
  } catch (error) {
    return refuse(`its capsule has no readable ${what}`, error);
  }
  if (entry.uid !== userInfo().uid) refuse(`its capsule ${what} belongs to another user`);
  return entry;
}

async function assertDirectory(path: string, what: string): Promise<void> {
  if (!(await ownedEntry(path, what)).isDirectory())
    refuse(`its capsule ${what} is not a directory`);
}

/** The directory a capsule link names, or undefined when preparation made no such link. */
async function capsuleLink(path: string): Promise<string | undefined> {
  try {
    return await readlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The path when it is still an executable regular file; a retained capsule may outlive it. */
async function executableFile(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  try {
    if (!(await stat(path)).isFile()) return undefined;
    await access(path, constants.X_OK);
    return path;
  } catch (error) {
    // Deleted or lost +x since preparation: the worker then resolves its own, as without a link.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

async function privateTemporary(boundary: string): Promise<string> {
  const directory = await capsuleLink(join(boundary, 'tmp'));
  if (!directory || !TEMPORARY.test(directory))
    return refuse('its capsule has no private temp directory');
  const entry = await ownedEntry(directory, 'temp directory');
  if (!entry.isDirectory() || entry.mode & 0o077)
    refuse('its capsule temp directory is not private');
  return directory;
}

/** Other trials' Claude homes: `<workspace>/.farmslot-runtime/<checkout>/.blind-claude`. */
async function trialClaudeHomes(capsule: string): Promise<string[]> {
  const runtimes = join(dirname(dirname(dirname(capsule))), '.farmslot-runtime');
  let checkouts: string[];
  try {
    checkouts = await readdir(runtimes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const homes: string[] = [];
  for (const checkout of checkouts) {
    const home = join(runtimes, checkout, '.blind-claude');
    try {
      if ((await lstat(home)).isDirectory()) homes.push(home);
    } catch (error) {
      // A checkout without a Claude trial, or a stray file beside the checkouts.
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return homes;
}

function sandboxExit(profile: string, command: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(
      SANDBOX,
      ['-f', profile, ...command],
      { env: {}, cwd: '/', timeout: PROBE_TIMEOUT_MS },
      (error) => {
        if (!error) resolve(0);
        else if (typeof error.code === 'number') resolve(error.code);
        else reject(error);
      },
    );
  });
}

/**
 * The same checks every terminal blind launch starts with (blind-git.ts): the profile loads, and
 * it denies shared temp and other trials' homes, which one from an earlier Farmslot did not.
 */
async function assertSeatbelt(capsule: string, profile: string): Promise<void> {
  const entry = await ownedEntry(profile, 'sandbox profile');
  if (!entry.isFile() || !entry.size) refuse('its capsule sandbox profile is not a regular file');
  try {
    await access(profile, constants.R_OK);
    await access(SANDBOX, constants.X_OK);
  } catch (error) {
    refuse(`this node cannot run ${SANDBOX} with its capsule profile`, error);
  }
  if ((await sandboxExit(profile, ['/usr/bin/true'])) !== 0)
    refuse('macOS rejected its capsule sandbox profile');
  for (const denied of ['/private/tmp', ...(await trialClaudeHomes(capsule))])
    if ((await sandboxExit(profile, ['/bin/ls', denied])) === 0)
      refuse(
        'it was prepared by an earlier Farmslot and could read files of other runs; start a new trial',
      );
}

/** Validates the capsule on this host and returns what its worker runs with, or throws. */
export async function prepareBlindBoundary(
  blind: NativeWorkerBlindBoundary,
): Promise<PreparedBlindBoundary> {
  const boundary = join(blind.capsule, 'boundary');
  await assertDirectory(blind.capsule, 'directory');
  await assertDirectory(boundary, 'boundary');
  await assertDirectory(join(boundary, 'bin'), 'command stand-ins');
  const temporary = await privateTemporary(boundary);
  const profile = join(boundary, 'sandbox.sb');
  const runnerHome = join(temporary, 'runner-home');
  if (blind.seatbelt) {
    await assertSeatbelt(blind.capsule, profile);
    await mkdir(runnerHome, { recursive: true, mode: 0o700 });
  }
  const piHome = await capsuleLink(join(boundary, 'pi-agent'));
  // Exists only for a sandboxed trial: the profile denies the operator's Claude home.
  const claudeHome = await capsuleLink(join(boundary, 'claude-config'));
  const allowed = new Set(blind.environmentNames);
  for (const name of BOUNDARY_MARKERS) allowed.delete(name);
  // The helper the node service runs, linked at preparation (blind-git.py capture_helper).
  const captureHelper = await executableFile(
    await capsuleLink(join(boundary, 'bin', 'capture-helper')),
  );
  return {
    environment(base) {
      const admitted = Object.fromEntries(
        Object.entries(base).filter(([name, value]) => allowed.has(name) && value !== undefined),
      );
      return {
        ...admitted,
        ...(piHome && !admitted.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: piHome } : {}),
        ...(claudeHome && !admitted.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: claudeHome } : {}),
        PATH: [
          join(boundary, 'bin'),
          ...(base.PATH ?? '')
            .split(delimiter)
            .filter((entry) => entry && entry !== join(boundary, 'bin')),
        ].join(delimiter),
        TMPDIR: temporary,
        TMP: temporary,
        TEMP: temporary,
        FARMSLOT_BLIND_BROKER_DIR: join(temporary, 'broker'),
        // Seatbelt denies the host broker socket in /tmp; the trial's broker binds in its own.
        CAPTURE_HELPER_SOCKET: join(temporary, 'broker', 'capture-helper.sock'),
        ...(captureHelper ? { CAPTURE_HELPER_PATH: captureHelper } : {}),
        MAC_CHROMIUM_TMPDIR: temporary,
        // Claude ignores TMPDIR and makes /tmp/claude-<uid>, which Seatbelt denies. So does zsh,
        // whose heredocs go to $TMPPREFIX*, by default /tmp/zsh*.
        ...(blind.seatbelt
          ? { CLAUDE_CODE_TMPDIR: temporary, TMPPREFIX: join(temporary, 'zsh') }
          : {}),
        ...blind.environment,
      };
    },
    ...(blind.seatbelt
      ? { processSandbox: { executable: SANDBOX, args: ['-f', profile], runnerHome } }
      : {}),
  };
}

/** Where a blind worker's transcripts are, recorded with its session for usage accounting. */
export function blindRunnerHomes(
  blind: NativeWorkerBlindBoundary,
  set: Record<string, string>,
  host: NodeJS.ProcessEnv,
): { codexHome: string; claudeConfigDir: string } {
  // An unsandboxed proof worker keeps the home its host uses.
  const home = (name: string) => set[name] ?? (blind.seatbelt ? '' : (host[name] ?? ''));
  let claudeConfigDir = home('CLAUDE_CONFIG_DIR');
  if (!claudeConfigDir) {
    try {
      claudeConfigDir = readlinkSync(join(blind.capsule, 'boundary', 'claude-config'));
    } catch (error) {
      // A proof trial has no Claude home of its own.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { codexHome: home('CODEX_HOME'), claudeConfigDir };
}

/** Read through the sandbox: what the worker cannot open does not count (blind-git.py). */
function storedClaudeLogin(profile: string, home: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      SANDBOX,
      ['-f', profile, '/bin/cat', join(home, '.credentials.json')],
      { env: {}, cwd: '/', timeout: PROBE_TIMEOUT_MS },
      (error, stdout) => {
        if (error) return resolve(false);
        try {
          const token: unknown = JSON.parse(stdout)?.claudeAiOauth?.accessToken;
          resolve(typeof token === 'string' && token.trim() !== '');
        } catch {
          // Not JSON, so it holds no login; the caller refuses the launch and names the remedy.
          resolve(false);
        }
      },
    );
  });
}

/** A sandboxed worker cannot reach the operator's login, so it must bring its own. Names only. */
export async function assertBlindLogin(
  blind: NativeWorkerBlindBoundary,
  environment: NodeJS.ProcessEnv,
  runner: string,
  node: string,
): Promise<void> {
  if (!blind.authEnvironment || blind.authEnvironment.some((name) => environment[name]?.trim()))
    return;
  const { capsule, storedLoginHome } = blind;
  if (
    storedLoginHome &&
    (await storedClaudeLogin(join(capsule, 'boundary', 'sandbox.sb'), storedLoginHome))
  )
    return;
  throw new NativeRunnerAuthError({
    runner,
    node,
    detail: `a blind trial worker cannot read the operator login. Set one of ${blind.authEnvironment.join(', ')} in this machine's pool environment, or in the environment its native host starts from`,
  });
}
