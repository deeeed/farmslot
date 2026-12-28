// node/github-account-routing.ts — multiplayer-safe node/user-local GitHub owner -> account routing.
//
// Shared project.json files must never pin a personal GitHub username. Each machine/operator
// keeps an optional local mapping under `<FARMSLOT_HOME>/github-accounts.json` (or the layout-2
// config directory) and/or `FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER`, mapping repo owners/orgs (or `*`)
// to the `gh` keyring login to use for that owner.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { currentFarmPaths, type FarmPathEnv } from './farm-paths.js';

export const GITHUB_ACCOUNTS_ROUTING_FILENAME = 'github-accounts.json';
export const GITHUB_ACCOUNTS_BY_OWNER_ENV = 'FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER';

/** Standard GitHub login / org slug: 1-39 ASCII alphanumerics or internal hyphens (never underscores/tokens). */
const GITHUB_IDENTIFIER_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;

export class GitHubAccountRoutingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubAccountRoutingError';
  }
}

export interface LocalGitHubAccountEntry {
  owner: string;
  login: string;
  source: 'file' | 'env';
}

export interface LocalGitHubAccountRouting {
  /** Canonical lowercase owner (or '*') -> normalized lowercase GitHub login. */
  byOwner: ReadonlyMap<string, string>;
  /** Effective entries preserving display owner casing for diagnostics. */
  entries: readonly LocalGitHubAccountEntry[];
  /** Resolved path to the local github-accounts.json file. */
  filePath: string;
  /** True when github-accounts.json was present on disk. */
  fileExists: boolean;
  /** True when FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER contributed entries. */
  hasEnvOverride: boolean;
}

export interface ReadGitHubAccountRoutingOptions {
  env?: FarmPathEnv;
  /** Override the config file path directly (useful for isolated tests). */
  filePath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve the node/user-local github-accounts.json path for the active Farmslot home. */
export function githubAccountsRoutingPath(env: FarmPathEnv = process.env): string {
  return path.join(currentFarmPaths('node', env).config, GITHUB_ACCOUNTS_ROUTING_FILENAME);
}

function unwrapMappingObject(parsed: unknown, sourceLabel: string): Record<string, unknown> {
  if (!isPlainObject(parsed)) {
    throw new GitHubAccountRoutingError(
      `Invalid GitHub account routing in ${sourceLabel}: expected a JSON object mapping owner/org names to GitHub usernames`,
    );
  }
  const keys = Object.keys(parsed);
  if (
    keys.length === 1 &&
    (keys[0] === 'githubAccountsByOwner' || keys[0] === 'accountsByOwner') &&
    isPlainObject(parsed[keys[0]])
  ) {
    return parsed[keys[0]] as Record<string, unknown>;
  }
  return parsed;
}

function parseMappingJson(
  raw: string,
  sourceLabel: string,
  source: 'file' | 'env',
): Map<string, LocalGitHubAccountEntry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never include raw file/env text in errors so accidental tokens never leak.
    throw new GitHubAccountRoutingError(
      `Invalid JSON in GitHub account routing (${sourceLabel}): fix the syntax or remove it`,
    );
  }
  const rawMap = unwrapMappingObject(parsed, sourceLabel);
  const result = new Map<string, LocalGitHubAccountEntry>();
  for (const [rawOwner, rawLogin] of Object.entries(rawMap)) {
    const owner = rawOwner.trim();
    if (!owner || (owner !== '*' && !GITHUB_IDENTIFIER_RE.test(owner))) {
      throw new GitHubAccountRoutingError(
        `Invalid owner key in GitHub account routing (${sourceLabel}): owner keys must be GitHub org/user names or "*"`,
      );
    }
    if (typeof rawLogin !== 'string') {
      throw new GitHubAccountRoutingError(
        `Invalid GitHub account login for owner "${owner}" in ${sourceLabel}: expected a GitHub username string`,
      );
    }
    const login = rawLogin.trim();
    if (!login || !GITHUB_IDENTIFIER_RE.test(login)) {
      // Never echo the invalid value in case a token was pasted instead of a username.
      throw new GitHubAccountRoutingError(
        `Invalid GitHub account login for owner "${owner}" in ${sourceLabel}: expected a GitHub username (never a token)`,
      );
    }
    const key = owner.toLowerCase();
    const normalizedLogin = login.toLowerCase();
    const existing = result.get(key);
    if (existing && existing.login !== normalizedLogin) {
      throw new GitHubAccountRoutingError(
        `Conflicting case-insensitive owner mapping for "${owner}" in ${sourceLabel}`,
      );
    }
    result.set(key, { owner, login: normalizedLogin, source });
  }
  return result;
}

/**
 * Read the local owner/org -> GitHub login map from `<config>/github-accounts.json`
 * and overlay any entries from `FARMSLOT_GITHUB_ACCOUNTS_BY_OWNER`.
 * Missing file gracefully no-ops; malformed JSON or invalid values throw without leaking secrets.
 */
export function readLocalGitHubAccountRouting(
  options: ReadGitHubAccountRoutingOptions = {},
): LocalGitHubAccountRouting {
  const env = options.env ?? process.env;
  const filePath = options.filePath ?? githubAccountsRoutingPath(env);
  const merged = new Map<string, LocalGitHubAccountEntry>();
  let fileExists = false;

  let rawFile: string | undefined;
  try {
    rawFile = readFileSync(filePath, 'utf8');
    fileExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new GitHubAccountRoutingError(
        `Cannot read GitHub account routing file ${filePath}: ${(error as NodeJS.ErrnoException).code ?? 'read error'}`,
      );
    }
  }

  if (rawFile !== undefined) {
    for (const [key, entry] of parseMappingJson(rawFile, filePath, 'file')) {
      merged.set(key, entry);
    }
  }

  const rawEnv = env[GITHUB_ACCOUNTS_BY_OWNER_ENV]?.trim();
  let hasEnvOverride = false;
  if (rawEnv) {
    const envEntries = parseMappingJson(rawEnv, GITHUB_ACCOUNTS_BY_OWNER_ENV, 'env');
    hasEnvOverride = envEntries.size > 0;
    for (const [key, entry] of envEntries) {
      merged.set(key, entry);
    }
  }

  const byOwner = new Map<string, string>();
  const entries: LocalGitHubAccountEntry[] = [];
  for (const [key, entry] of merged) {
    byOwner.set(key, entry.login);
    entries.push(entry);
  }

  return { byOwner, entries, filePath, fileExists, hasEnvOverride };
}

/**
 * Resolve the configured local GitHub login for a repository owner/org (case-insensitive),
 * falling back to `*` when configured, or `undefined` when unmapped.
 */
export function resolveLocalGitHubAccountForOwner(
  owner: string,
  options: ReadGitHubAccountRoutingOptions = {},
): string | undefined {
  const key = owner.trim().toLowerCase();
  if (!key) return undefined;
  const routing = readLocalGitHubAccountRouting(options);
  return routing.byOwner.get(key) ?? routing.byOwner.get('*');
}

/**
 * The login for a GitHub write to `repo`, checked and resolved from one read of the routing.
 * Throws when github-accounts.json exists but maps no account for the owner: the ambient `gh`
 * account would publish under an identity nobody chose. Without the file, `undefined` keeps a
 * single-account machine on its ambient account.
 */
export function resolveLocalGitHubAccountForWrite(
  repo: string,
  options: ReadGitHubAccountRoutingOptions = {},
): string | undefined {
  const routing = readLocalGitHubAccountRouting(options);
  const owner = extractGitHubOwnerFromRepo(repo);
  const login = owner && (routing.byOwner.get(owner.toLowerCase()) ?? routing.byOwner.get('*'));
  if (login || !routing.fileExists) return login || undefined;
  throw new GitHubAccountRoutingError(
    owner
      ? `Refusing to write to ${repo}: GitHub owner "${owner}" has no mapped account in ${routing.filePath}. ` +
          `Add "${owner}": "<gh login>" (or a "*" default) to ${GITHUB_ACCOUNTS_ROUTING_FILENAME} on the gateway machine, then retry.`
      : `Refusing to write to "${repo}": its GitHub owner cannot be read, so no account in ${routing.filePath} applies.`,
  );
}

/**
 * Extract the GitHub owner/org from a repo slug or git remote URL:
 * `owner/repo`, `host/owner/repo`, `https://github.com/owner/repo.git`, `git@github.com:owner/repo.git`.
 */
export function extractGitHubOwnerFromRepo(repo: string | undefined | null): string | undefined {
  const trimmed = repo?.trim();
  if (!trimmed) return undefined;
  let repoPath = trimmed;
  const scp = /^[^@/]+@[^:/]+:(.+)$/.exec(trimmed);
  if (scp) {
    repoPath = scp[1];
  } else if (trimmed.includes('://')) {
    try {
      repoPath = new URL(trimmed).pathname;
    } catch {
      // Malformed URLs yield no owner rather than throwing in diagnostic callers.
      return undefined;
    }
  }
  const parts = repoPath
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .split('/');
  if (parts.length === 3 && !scp && !trimmed.includes('://')) {
    parts.splice(0, 1);
  }
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return GITHUB_IDENTIFIER_RE.test(parts[0]) ? parts[0] : undefined;
}

/**
 * Extract the GitHub owner/org from a REST endpoint path or full API URL targeting `/repos/:owner/:repo/...`.
 */
export function extractGitHubOwnerFromRestPath(restPath: string): string | undefined {
  const trimmed = restPath.trim();
  if (!trimmed) return undefined;
  let pathname = trimmed;
  if (trimmed.includes('://')) {
    try {
      pathname = new URL(trimmed).pathname;
    } catch {
      // Malformed URLs yield no owner; the HTTP layer reports the invalid URL.
      return undefined;
    }
  } else {
    pathname = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  }
  const match = /(?:^|\/)repos\/([^/]+)\/[^/]+(?:\/|$)/.exec(pathname);
  const owner = match?.[1];
  return owner && GITHUB_IDENTIFIER_RE.test(owner) ? owner : undefined;
}
