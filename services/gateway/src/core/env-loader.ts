import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { expandHome } from '@farmslot/protocol/node/farmslot-home';

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Gateway identity is read exclusively from the credential store, never
 * imported from `.env` files.
 */
const DISALLOWED_ENV_FILE_KEYS = new Set(['FARMSLOT_GATEWAY_TOKEN', 'FARMSLOT_GATEWAY_PASSWORD']);

/**
 * Instance-selector keys that a per-home `.env` overlay must never rewrite
 * after the gateway has already resolved its home and acquired its lock.
 */
const HOME_OVERLAY_FROZEN_KEYS = new Set(['HOME', 'FARMSLOT_ROOT']);

export interface EnvLoaderLogger {
  log: (message: string) => void;
  warn: (message: string) => void;
}

export interface LoadGatewayEnvFilesOptions {
  /** Checkout / farmslot root directory containing the primary `.env`. */
  rootDir: string;
  /**
   * Farmslot home directory containing an optional per-instance `.env` overlay
   * (loaded after checkout `.env`). May be a callback so it is evaluated after
   * checkout `.env` has been applied to `env` (for example `(env) => farmslotHome(env)`).
   */
  homeDir: string | ((env: NodeJS.ProcessEnv) => string);
  /** Target environment object to populate (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Pinned `FARMSLOT_HOME` value that `.env` files must not override. */
  pinnedFarmslotHome?: string;
  /** Pinned `GATEWAY_HOST` value that `.env` files must not override. */
  pinnedGatewayHost?: string;
  /**
   * Pinned `GATEWAY_PORT` value (the port already captured by the gateway listener)
   * that `.env` files must not override so runtime port consumers stay consistent
   * with the listener.
   */
  pinnedGatewayPort?: string;
  /** Logger for load/warning messages (defaults to `console`). */
  logger?: EnvLoaderLogger;
}

export interface LoadGatewayEnvFilesResult {
  /** Resolved paths of `.env` files that were successfully loaded, in load order. */
  loadedPaths: string[];
}

/**
 * Parse a `KEY=VALUE`-per-line `.env` file: skips blank lines and `#` comments,
 * accepts an optional `export ` prefix, validates POSIX env var names, and strips
 * one matching pair of surrounding single or double quotes.
 */
export function parseGatewayEnvFile(content: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const rawLine of content.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed
      .slice(0, eqIdx)
      .trim()
      .replace(/^export\s+/, '');
    if (!ENV_KEY_RE.test(key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      (value[0] === '"' || value[0] === "'") &&
      value[value.length - 1] === value[0]
    ) {
      value = value.slice(1, -1);
    }
    entries.push([key, value]);
  }
  return entries;
}

function canonicalEnvPath(filePath: string): string {
  const resolved = resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = dirname(resolved);
    try {
      return join(realpathSync(parent), basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function sameHomePath(candidate: string, pinned: string): boolean {
  if (candidate === pinned) return true;
  return canonicalEnvPath(expandHome(candidate)) === canonicalEnvPath(expandHome(pinned));
}

function loadSingleEnvFile(options: {
  envPath: string;
  env: NodeJS.ProcessEnv;
  pinnedFarmslotHome?: string;
  pinnedGatewayHost?: string;
  pinnedGatewayPort?: string;
  freezeInstanceSelectors?: boolean;
  logger: EnvLoaderLogger;
  warnOnMissing: boolean;
  throwOnReadError: boolean;
}): boolean {
  const {
    envPath,
    env,
    pinnedFarmslotHome,
    pinnedGatewayHost,
    pinnedGatewayPort,
    freezeInstanceSelectors = false,
    logger,
    warnOnMissing,
    throwOnReadError,
  } = options;
  let content: string;
  try {
    content = readFileSync(envPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (warnOnMissing) {
        logger.warn(
          `[env] ${envPath} not found — should be configured (see .env.sample if available)`,
        );
      }
      return false;
    }
    const message = `[env] failed to load ${envPath}: ${(err as Error).message}`;
    if (throwOnReadError) {
      throw new Error(message, { cause: err });
    }
    logger.warn(message);
    return false;
  }

  for (const [key, value] of parseGatewayEnvFile(content)) {
    if (DISALLOWED_ENV_FILE_KEYS.has(key)) {
      continue;
    }
    if (key === 'FARMSLOT_HOME' && pinnedFarmslotHome) {
      if (value && !sameHomePath(value, pinnedFarmslotHome)) {
        logger.warn(
          `[env] ignoring FARMSLOT_HOME=${value} from ${envPath}; keeping pinned FARMSLOT_HOME=${pinnedFarmslotHome}`,
        );
      }
      continue;
    }
    if (key === 'GATEWAY_HOST' && pinnedGatewayHost) {
      if (value && value !== pinnedGatewayHost) {
        logger.warn(
          `[env] ignoring GATEWAY_HOST=${value} from ${envPath}; keeping pinned GATEWAY_HOST=${pinnedGatewayHost}`,
        );
      }
      continue;
    }
    if (freezeInstanceSelectors && HOME_OVERLAY_FROZEN_KEYS.has(key)) {
      if (value && value !== env[key]) {
        logger.warn(
          `[env] ignoring ${key}=${value} from ${envPath}; keeping active instance selector`,
        );
      }
      continue;
    }
    if (key === 'GATEWAY_PORT' && pinnedGatewayPort) {
      if (value === pinnedGatewayPort) {
        env[key] = value;
      } else if (value) {
        logger.warn(
          `[env] ignoring GATEWAY_PORT=${value} from ${envPath}; keeping pinned GATEWAY_PORT=${pinnedGatewayPort}`,
        );
      }
      continue;
    }
    env[key] = value;
  }

  logger.log(`[env] loaded ${envPath}`);
  return true;
}

/**
 * Load gateway `.env` files into `env`, force-overriding existing entries
 * (Node `--env-file` won't override, causing stale values after `tsx watch`
 * reload):
 * 1. `<rootDir>/.env` (checkout defaults / bind & node settings; warns on ENOENT)
 * 2. `<homeDir>/.env` (per-instance overlay such as `~/.farmslot-dev/.env`;
 *    loaded if its path differs from `<rootDir>/.env`, silently ignored on ENOENT,
 *    throws on non-ENOENT read errors, and never redirects `FARMSLOT_HOME`)
 */
export function loadGatewayEnvFiles(
  options: LoadGatewayEnvFilesOptions,
): LoadGatewayEnvFilesResult {
  const env = options.env ?? process.env;
  const logger = options.logger ?? console;
  const loadedPaths: string[] = [];

  const rootEnvPath = resolve(options.rootDir, '.env');
  if (
    loadSingleEnvFile({
      envPath: rootEnvPath,
      env,
      pinnedFarmslotHome: options.pinnedFarmslotHome,
      pinnedGatewayHost: options.pinnedGatewayHost,
      pinnedGatewayPort: options.pinnedGatewayPort,
      logger,
      warnOnMissing: true,
      throwOnReadError: false,
    })
  ) {
    loadedPaths.push(rootEnvPath);
  }

  const resolvedHomeDir =
    typeof options.homeDir === 'function' ? options.homeDir(env) : options.homeDir;
  if (resolvedHomeDir.trim()) {
    const homeEnvPath = resolve(resolvedHomeDir, '.env');
    if (canonicalEnvPath(homeEnvPath) !== canonicalEnvPath(rootEnvPath)) {
      if (
        loadSingleEnvFile({
          envPath: homeEnvPath,
          env,
          // Freeze the selected instance home and instance selectors so
          // `$FARMSLOT_HOME/.env` cannot redirect credential/run state to
          // another directory after lock selection.
          pinnedFarmslotHome: options.pinnedFarmslotHome ?? resolvedHomeDir,
          pinnedGatewayHost: options.pinnedGatewayHost,
          pinnedGatewayPort: options.pinnedGatewayPort,
          freezeInstanceSelectors: true,
          logger,
          warnOnMissing: false,
          throwOnReadError: true,
        })
      ) {
        loadedPaths.push(homeEnvPath);
      }
    }
  }

  return { loadedPaths };
}
