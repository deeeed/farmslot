import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { EXEC_TIMEOUT_EXIT_CODE, type ExecResult } from '../../core/exec.js';
import { withFarmGitConfig } from '../../core/farm-git.js';
import { execOnSlot, type SlotVars } from '../../core/index.js';
import { shellQuote } from '../../core/tmux.js';

import type { CheckStep } from './shared.js';

/**
 * Git config slots commit with: a project identity over farm-wide defaults.
 * A slot left on its node's defaults pushed unsigned commits (or had
 * no user.email) and branch rules requiring signatures rejected them (GH013).
 */
export const GIT_IDENTITY_KEYS = [
  'user.name',
  'user.email',
  'user.signingkey',
  'commit.gpgsign',
  'gpg.format',
  'gpg.program',
] as const;

export type GitIdentity = Partial<Record<(typeof GIT_IDENTITY_KEYS)[number], string>>;

/** git's boolean grammar for config values. */
const GIT_BOOLEAN = /^(true|false|yes|no|on|off|1|0)$/i;
export const isGitTrue = (value: string | undefined) => /^(true|yes|on|1)$/i.test(value ?? '');

export function gitIdentityConfigPath(home = farmslotHome()): string {
  return path.join(home, 'git-identity.json');
}

/**
 * The signing format a key implies: ssh key literals, key file paths (public or
 * private) and bare .pub names are ssh; OpenPGP ids, fingerprints and user ids
 * never contain a slash.
 */
export function signingKeyFormat(key: string): 'ssh' | 'openpgp' {
  return /^(ssh-|key::|~)|\/|\.pub$/.test(key) ? 'ssh' : 'openpgp';
}

/** Only ssh and openpgp are inferred; another explicit format (x509) is taken as given. */
const formatContradicts = (format: string, key: string) =>
  (format === 'ssh' || format === 'openpgp') && format !== signingKeyFormat(key);

function validateGitIdentity(data: unknown, filePath: string): GitIdentity {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid ${filePath}: expected an object of git config values`);
  }
  for (const [key, value] of Object.entries(data)) {
    if (!(GIT_IDENTITY_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `Invalid ${filePath}: unknown key ${key} (expected ${GIT_IDENTITY_KEYS.join(', ')})`,
      );
    }
    if (typeof value !== 'string') {
      throw new Error(`Invalid ${filePath}: ${key} must be a string`);
    }
    if (key === 'commit.gpgsign' && !GIT_BOOLEAN.test(value)) {
      throw new Error(`Invalid ${filePath}: commit.gpgsign must be a git boolean, got ${value}`);
    }
  }
  const identity = data as GitIdentity;
  const key = identity['user.signingkey'];
  const format = identity['gpg.format'];
  if (key !== undefined && format !== undefined && formatContradicts(format, key)) {
    throw new Error(
      `Invalid ${filePath}: gpg.format=${format} contradicts user.signingkey=${key} (${signingKeyFormat(key)} key)`,
    );
  }
  return identity;
}

/**
 * The farm's `<FARMSLOT_HOME>/git-identity.json` keys, overlaid by `projects[projectId]`.
 * Signing keys imply ssh for ssh-/key:: literals or .pub paths, otherwise openpgp;
 * an explicit gpg.format must agree. Null when absent: prepare copies nothing.
 */
export function loadGitIdentity(home = farmslotHome(), projectId?: string): GitIdentity | null {
  const filePath = gitIdentityConfigPath(home);
  if (!existsSync(filePath)) return null;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid ${filePath}: ${(err as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Invalid ${filePath}: expected an object of git config values`);
  }
  const { projects, ...defaults } = data as Record<string, unknown>;
  const identity = validateGitIdentity(defaults, filePath);
  let selected = identity;
  if (projects !== undefined) {
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) {
      throw new Error(`Invalid ${filePath}: projects must be an object of project git identities`);
    }
    for (const [project, values] of Object.entries(projects)) {
      const context = `${filePath} projects.${project}`;
      const override = validateGitIdentity(values, context);
      const merged = validateGitIdentity({ ...identity, ...override }, context);
      if (project === projectId) selected = merged;
    }
  }
  return selected;
}

/**
 * Identity keys set in the slot repo (`local`: its own config only); unset keys
 * are omitted. A config git cannot read (any exit but 1, "key not set") throws.
 */
export async function readGitIdentity(
  vars: SlotVars,
  scope: 'local' | 'effective' = 'effective',
): Promise<GitIdentity> {
  const git = `git -C ${shellQuote(vars.remoteRepo)} config${scope === 'local' ? ' --local' : ''}`;
  const result = await execOnSlot(
    vars,
    `for k in ${GIT_IDENTITY_KEYS.join(' ')}; do v=$(${git} --get "$k"); rc=$?; if [ $rc -gt 1 ]; then exit $rc; fi; printf '%s\\t%s\\n' "$k" "$v"; done`,
    { timeout: 15_000 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `cannot read git config in ${vars.remoteRepo} (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
  const identity: Record<string, string> = {};
  for (const line of result.stdout.split('\n')) {
    const [key, value] = line.split('\t');
    if (key && value) identity[key] = value;
  }
  return identity;
}

/**
 * Write the farm identity into the slot repo's local config (never global),
 * only the keys it lacks or holds differently, so the node's global config
 * cannot change what the slot commits as. `gpg.program` is skipped when the
 * program does not resolve on the slot's machine, since its path is
 * host-specific. Returns a one-line summary for the prepare step.
 */
export async function syncGitIdentity(vars: SlotVars, identity: GitIdentity): Promise<string> {
  if (identity['user.signingkey'] !== undefined) {
    identity = {
      ...identity,
      'gpg.format': identity['gpg.format'] ?? signingKeyFormat(identity['user.signingkey']),
    };
  }
  const current = await readGitIdentity(vars, 'local');
  const changed = GIT_IDENTITY_KEYS.filter(
    (key) => identity[key] !== undefined && identity[key] !== current[key],
  );
  if (changed.length === 0) return 'Git identity up to date';

  const git = `git -C ${shellQuote(vars.remoteRepo)} config --local`;
  const writes = changed.map((key) => {
    const value = identity[key]!;
    const write = `${git} ${key} ${shellQuote(value)} && echo ${shellQuote(`wrote ${key}`)}`;
    return key === 'gpg.program'
      ? `if command -v ${shellQuote(value)} >/dev/null 2>&1; then ${write}; else echo ${shellQuote(`skipped gpg.program: ${value} not found`)}; fi`
      : write;
  });
  const result = await execOnSlot(vars, writes.join(' && '));
  if (result.exitCode !== 0) {
    throw new Error(
      `cannot write git identity in ${vars.remoteRepo}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  const lines = result.stdout.trim().split('\n').filter(Boolean);
  const written = lines.filter((line) => line.startsWith('wrote ')).map((line) => line.slice(6));
  const skipped = lines.filter((line) => !line.startsWith('wrote ')).join('; ');
  const summary = written.length
    ? `Git identity written: ${written.join(', ')}`
    : 'Git identity up to date';
  return skipped ? `${summary} (${skipped})` : summary;
}

export type SigningExecutor = (
  command: string,
  timeoutMs: number,
  options?: { cwd?: string },
) => Promise<ExecResult>;

/** Bound for the test signature in `slot.check` (stays within CLI's 30s idle budget). */
export const SIGNING_PROBE_TIMEOUT_MS = 20_000;
/** Longer signing probe budget + single transient-load retry for streaming `slot.prepare`. */
export const PREPARE_SIGNING_PROBE_TIMEOUT_MS = 45_000;
export const PREPARE_SIGNING_PROBE_ATTEMPTS = 2;
/** Quick `$HOME` fallback probe budget to distinguish macOS volume/TCC hangs from pinentry. */
export const FALLBACK_SIGNING_PROBE_TIMEOUT_MS = 5_000;

/**
 * Extract a macOS removable/external volume root (`/Volumes/<name>`) when `repoDir` lives under
 * `/Volumes/`, or `undefined` otherwise.
 */
export function removableVolumePath(repoDir: string): string | undefined {
  const normalized = path.posix.normalize(repoDir);
  const match = /^\/Volumes\/([^/]+)/.exec(normalized);
  return match ? `/Volumes/${match[1]}` : undefined;
}

function macOsProtectedPath(repoDir: string, osType: string): string | undefined {
  if (osType && osType !== 'darwin') return undefined;
  const volume = removableVolumePath(repoDir);
  if (volume) return volume;
  if (osType !== 'darwin') return undefined;
  const normalized = path.posix.normalize(repoDir);
  const match = /^\/Users\/[^/]+\/(Desktop|Documents|Downloads)(?:\/|$)/.exec(normalized);
  return match ? `/Users/${normalized.split('/')[2]}/${match[1]}` : undefined;
}

function buildHomeSigningProbeCommand(identity: GitIdentity, format: string): string | undefined {
  if (format === 'ssh') {
    const key = identity['user.signingkey'];
    // Only probe when a real key file can actually sign; never fake signing with `ssh-add -L`,
    // which only lists keys and misses confirmation-gated SSH keys that hang on sign.
    if (!key || /^(ssh-|key::)/.test(key)) return undefined;
    return `cd "$HOME" && printf 'farmslot signing probe\\n' | ssh-keygen -Y sign -n git -f ${shellQuote(key)} >/dev/null 2>&1`;
  }
  if (format !== 'openpgp') return undefined;
  const gpgProgram = identity['gpg.program'] || 'gpg';
  const keyArgs = identity['user.signingkey']
    ? `-bsau ${shellQuote(identity['user.signingkey'])}`
    : '-bsa';
  return `cd "$HOME" && printf 'farmslot signing probe\\n' | ${shellQuote(gpgProgram)} --status-fd=2 ${keyArgs} >/dev/null 2>&1`;
}

interface SigningProbeOutcome {
  probe: ExecResult;
  homeProbe?: ExecResult;
}

async function runSigningProbeWithRetry(
  execute: SigningExecutor,
  command: string,
  timeoutMs: number,
  attempts: number | undefined,
  options: {
    onRetry?: (attempt: number, timeoutMs: number) => void;
    homeProbeCommand?: string;
  } = {},
): Promise<SigningProbeOutcome> {
  const maxAttempts = Math.max(1, attempts ?? 1);
  let probe = await execute(command, timeoutMs);
  let homeProbe: ExecResult | undefined;
  for (let attempt = 1; probe.exitCode === EXEC_TIMEOUT_EXIT_CODE; attempt++) {
    if (options.homeProbeCommand && homeProbe === undefined) {
      homeProbe = await execute(options.homeProbeCommand, FALLBACK_SIGNING_PROBE_TIMEOUT_MS, {
        cwd: '/',
      });
      if (homeProbe.exitCode !== EXEC_TIMEOUT_EXIT_CODE) break;
    }
    if (attempt >= maxAttempts) break;
    options.onRetry?.(attempt, timeoutMs);
    probe = await execute(command, timeoutMs);
  }
  return { probe, homeProbe };
}

function formatSigningProbeResult(
  name: string,
  outcome: SigningProbeOutcome,
  context: {
    format: string;
    timeoutMs: number;
    machine: string;
    repoDir: string;
    protectedPath?: string;
    key: string;
    fix: string;
  },
): CheckStep {
  const { probe, homeProbe } = outcome;
  const { format, timeoutMs, machine, repoDir, protectedPath, key, fix } = context;
  if (probe.exitCode === EXEC_TIMEOUT_EXIT_CODE) {
    if (protectedPath && homeProbe && homeProbe.exitCode === 0) {
      return {
        name,
        status: 'fail',
        detail: `Commits are signed, but the signing probe in ${repoDir} timed out after ${timeoutMs / 1000} s on ${machine} while signing from $HOME succeeded (macOS is likely blocking ${protectedPath} behind a Files & Folders / Removable Volumes dialog). Fix: check and approve the macOS Files & Folders / Removable Volumes permission dialog on ${machine} for ${protectedPath} (System Settings > Privacy & Security > Files & Folders)`,
      };
    }
    if (protectedPath && homeProbe && homeProbe.exitCode !== EXEC_TIMEOUT_EXIT_CODE) {
      return {
        name,
        status: 'fail',
        detail: `Commits are signed, but accessing ${protectedPath} timed out after ${timeoutMs / 1000} s on ${machine} while the $HOME fallback probe returned exit ${homeProbe.exitCode} without hanging (macOS may be blocking ${protectedPath} behind a Files & Folders / Removable Volumes dialog). Fix: check the macOS Files & Folders / Removable Volumes dialog on ${machine} for ${protectedPath} (System Settings > Privacy & Security > Files & Folders), and verify signing key ${key}`,
      };
    }
    const agent = format === 'ssh' ? 'ssh-agent' : 'gpg-agent';
    const cause = format === 'ssh' ? '' : ' (likely a pinentry waiting for a passphrase)';
    return {
      name,
      status: 'fail',
      detail: `Commits are signed, but ${agent} did not answer within ${timeoutMs / 1000} s on ${machine} for key ${key}${cause}. Fix: ${format === 'ssh' ? fix : `unlock the key in gpg-agent on ${machine}`}`,
    };
  }
  if (probe.exitCode !== 0) {
    const cause = `${probe.stdout}\n${probe.stderr}`
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(' | ');
    return {
      name,
      status: 'fail',
      detail: `Commits are signed, but a test signature with key ${key} failed on ${machine} (exit ${probe.exitCode})${cause ? `: ${cause}` : ''}. Fix: ${fix}`,
    };
  }
  return { name, status: 'pass', detail: `Commits sign with key ${key}` };
}

/**
 * When the slot repo signs commits (or the farm identity asks it to), prove it
 * can: a test commit object signs (`git commit-tree -S` on the empty tree; no
 * ref is written).
 */
export async function checkCommitSigning(
  vars: SlotVars,
  farmIdentity: GitIdentity | null,
  options: {
    identityPath?: string;
    probeTimeoutMs?: number;
    probeAttempts?: number;
    onRetry?: (attempt: number, timeoutMs: number) => void;
    execute?: SigningExecutor;
    readIdentity?: (vars: SlotVars) => Promise<GitIdentity>;
  } = {},
): Promise<CheckStep> {
  const name = 'git.signing';
  const execute =
    options.execute ??
    ((command, timeout, execOptions) =>
      execOnSlot(vars, command, {
        timeout,
        ...(execOptions?.cwd ? { cwd: execOptions.cwd } : {}),
      }));
  const prepareFix = `run \`farmslot slot prepare ${vars.slotId}\`, which writes the farm identity into the repo`;
  let identity: GitIdentity;
  try {
    identity = await (options.readIdentity ?? readGitIdentity)(vars);
  } catch (err) {
    return { name, status: 'fail', detail: (err as Error).message };
  }
  const key = identity['user.signingkey'] ?? '(no user.signingkey)';
  if (!isGitTrue(identity['commit.gpgsign'])) {
    if (isGitTrue(farmIdentity?.['commit.gpgsign'])) {
      return {
        name,
        status: 'fail',
        detail: `The farm git identity signs commits, but commit.gpgsign is ${identity['commit.gpgsign'] ?? 'unset'} in ${vars.remoteRepo} (key ${key}). Fix: ${prepareFix}`,
      };
    }
    // A farm identity in the wrong FARMSLOT_HOME is otherwise silent.
    const detail = farmIdentity
      ? 'Commit signing is off'
      : `Commit signing is off (no farm git identity at ${options.identityPath ?? gitIdentityConfigPath()})`;
    return { name, status: 'skip', detail };
  }
  if (!identity['user.email']) {
    return {
      name,
      status: 'fail',
      detail: `Commits are signed, but user.email is unset in ${vars.remoteRepo}, so git cannot commit. Fix: ${farmIdentity?.['user.email'] ? prepareFix : 'set user.email in the farm git identity and run slot prepare'}`,
    };
  }

  const format = identity['gpg.format'] ?? 'openpgp';
  if (identity['user.signingkey'] && formatContradicts(format, key)) {
    const farmKey = farmIdentity?.['user.signingkey'];
    const farmFormat =
      farmIdentity?.['gpg.format'] ?? (farmKey !== undefined ? signingKeyFormat(farmKey) : format);
    const fix =
      farmIdentity && farmFormat === signingKeyFormat(farmKey ?? key)
        ? prepareFix
        : 'set matching user.signingkey and gpg.format in the farm git identity and run slot prepare';
    return {
      name,
      status: 'fail',
      detail: `Signing identity mismatch: gpg.format=${format}, but user.signingkey=${key} is an ${signingKeyFormat(key)} key in ${vars.remoteRepo}. Fix: ${fix}`,
    };
  }
  const fix = identity['user.signingkey']
    ? format === 'ssh'
      ? `check public key file ${key} and its matching private key or ssh-agent on ${vars.machine}`
      : `import key ${key} on ${vars.machine} and unlock its gpg-agent`
    : 'set user.signingkey in the farm git identity and run slot prepare';
  const git = `git -C ${shellQuote(vars.remoteRepo)}`;
  const timeoutMs = options.probeTimeoutMs ?? SIGNING_PROBE_TIMEOUT_MS;
  const probeCommand = withFarmGitConfig(
    `${git} commit-tree -S $(${git} hash-object -t tree /dev/null) -m 'farmslot signing probe' </dev/null 2>&1`,
  );
  const protectedPath = macOsProtectedPath(vars.remoteRepo, vars.osType);
  const homeProbeCommand = protectedPath
    ? buildHomeSigningProbeCommand(identity, format)
    : undefined;
  const outcome = await runSigningProbeWithRetry(
    execute,
    probeCommand,
    timeoutMs,
    options.probeAttempts,
    { onRetry: options.onRetry, homeProbeCommand },
  );
  return formatSigningProbeResult(name, outcome, {
    format,
    timeoutMs,
    machine: vars.machine,
    repoDir: vars.remoteRepo,
    protectedPath,
    key,
    fix,
  });
}
