import { constants, existsSync, type Stats } from 'node:fs';
import { access, lstat, readFile, readlink, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, join } from 'node:path';

import type { NativeWorkerBlindBoundary } from './blind-launch.js';

/** blind-git.py worker_temp allocates exactly this. */
const TEMPORARY = /^\/private\/tmp\/fs-blind-[a-z0-9_]+$/;

const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1,.localhost';

/** Values this launch derives from the capsule; a host value under these names is never used. */
const BOUNDARY_MARKERS = [
  'FARMSLOT_BLIND_TRIAL',
  'FARMSLOT_BLIND_NO_SKILLS',
  'FARMSLOT_BLIND_CDP_PORT',
  'FARMSLOT_BLIND_BROKER_DIR',
  'CAPTURE_HELPER_PATH',
  'CAPTURE_HELPER_SOCKET',
  'TMPPREFIX',
  'NODE_OPTIONS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export interface PreparedBlindBoundary {
  /** The worker's whole environment. Apply it last: it also puts the recording stand-ins first. */
  environment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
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

/** Validates the capsule on this host and returns what its worker runs with, or throws. */
export async function prepareBlindBoundary(
  blind: NativeWorkerBlindBoundary,
): Promise<PreparedBlindBoundary> {
  const boundary = join(blind.capsule, 'boundary');
  await assertDirectory(blind.capsule, 'directory');
  await assertDirectory(boundary, 'boundary');
  await assertDirectory(join(boundary, 'bin'), 'command stand-ins');
  const temporary = await privateTemporary(boundary);
  const piHome = await capsuleLink(join(boundary, 'pi-agent'));
  // Set here, not by the gateway: a new launch value would stop retained sessions from resuming.
  const piGuard = join(boundary, 'pi-agent', 'extensions', 'farmslot-blind-tmp-guard.js');
  const claudeGuard = join(boundary, 'claude-tmp-guard.mjs');
  const nodeEgressGuard = join(boundary, 'node-egress-guard.cjs');
  const allowed = new Set(blind.environmentNames);
  for (const name of BOUNDARY_MARKERS) allowed.delete(name);
  // The helper the node service runs, linked at preparation (blind-git.py capture_helper).
  const captureHelper = await executableFile(
    await capsuleLink(join(boundary, 'bin', 'capture-helper')),
  );
  let noProxy = DEFAULT_NO_PROXY;
  try {
    const raw = (await readFile(join(boundary, 'egress-allowlist'), 'utf8')).trim();
    if (raw) noProxy = raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const proxyEnv: Record<string, string> = {};
  if (blind.environment.HTTP_PROXY) proxyEnv.http_proxy = blind.environment.HTTP_PROXY;
  if (blind.environment.HTTPS_PROXY) proxyEnv.https_proxy = blind.environment.HTTPS_PROXY;
  if (blind.environment.ALL_PROXY) proxyEnv.all_proxy = blind.environment.ALL_PROXY;
  if (
    blind.environment.HTTP_PROXY ||
    blind.environment.HTTPS_PROXY ||
    blind.environment.ALL_PROXY
  ) {
    proxyEnv.NO_PROXY = noProxy;
    proxyEnv.no_proxy = noProxy;
  }
  return {
    environment(base) {
      const admitted = Object.fromEntries(
        Object.entries(base).filter(([name, value]) => allowed.has(name) && value !== undefined),
      );
      return {
        ...admitted,
        ...(piHome && !admitted.PI_CODING_AGENT_DIR ? { PI_CODING_AGENT_DIR: piHome } : {}),
        ...(existsSync(piGuard) ? { FARMSLOT_BLIND_PI_GUARD: piGuard } : {}),
        ...(existsSync(claudeGuard) ? { FARMSLOT_BLIND_CLAUDE_GUARD: claudeGuard } : {}),
        ...(existsSync(nodeEgressGuard)
          ? { NODE_OPTIONS: `--require ${JSON.stringify(nodeEgressGuard)}` }
          : {}),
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
        // The trial's capture-helper broker binds in its own directory, not the host's in /tmp.
        CAPTURE_HELPER_SOCKET: join(temporary, 'broker', 'capture-helper.sock'),
        ...(captureHelper ? { CAPTURE_HELPER_PATH: captureHelper } : {}),
        MAC_CHROMIUM_TMPDIR: temporary,
        // Claude ignores TMPDIR and makes /tmp/claude-<uid>. So does zsh, whose heredocs go to
        // $TMPPREFIX*, by default /tmp/zsh*.
        CLAUDE_CODE_TMPDIR: temporary,
        TMPPREFIX: join(temporary, 'zsh'),
        ...proxyEnv,
        ...blind.environment,
      };
    },
  };
}

/** Where a blind worker's transcripts are, recorded with its session for usage accounting. */
export function blindRunnerHomes(
  blind: NativeWorkerBlindBoundary,
  set: Record<string, string>,
  host: NodeJS.ProcessEnv,
): { codexHome: string; claudeConfigDir: string } {
  // The worker keeps the home its host uses.
  const home = (name: string) => set[name] ?? host[name] ?? '';
  return { codexHome: home('CODEX_HOME'), claudeConfigDir: home('CLAUDE_CONFIG_DIR') };
}
