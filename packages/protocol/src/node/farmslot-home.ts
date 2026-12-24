import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { currentFarmPaths } from './farm-paths.js';

export function expandHome(value: string): string {
  return value === '~' || value.startsWith('~/') ? path.join(homedir(), value.slice(1)) : value;
}

export function farmslotHome(env: NodeJS.ProcessEnv = process.env): string {
  return currentFarmPaths('node', env).home;
}

/** True when a pack source string names a git remote rather than a local directory. */
export function isGitPackSource(source: string): boolean {
  return /^(https?|ssh|git):\/\//.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);
}

/** Canonical checkout directory for a registered pack source inside a workspace. */
export function resolvePackCheckoutDir(workspaceRoot: string, source: string): string {
  return isGitPackSource(source)
    ? path.join(workspaceRoot, 'packs', path.basename(source).replace(/\.git$/, ''))
    : path.resolve(source);
}

const safePackSlug = (packName: string): string => packName.replace(/[^a-zA-Z0-9._-]/g, '_');

/**
 * Layout-invariant state and stdout paths anchored directly under `farmslotHome(env)`
 * so layout 1 -> layout 2 migration never orphans cooldown history or an active guard.
 */
export function packAutoUpdateStatePaths(env: NodeJS.ProcessEnv = process.env): {
  stateFile: string;
  stdoutDir: string;
  configFile: string;
  legacyConfigFile: string;
} {
  const home = farmslotHome(env);
  return {
    stateFile: path.join(home, 'state', 'pack-auto-update.json'),
    stdoutDir: path.join(home, 'state', 'pack-auto-update'),
    configFile: path.join(currentFarmPaths('gateway', env).config, 'auto-update.json'),
    legacyConfigFile: path.join(home, 'auto-update.json'),
  };
}

export function packAutoUpdateStdoutFile(packName: string, stateFile: string): string {
  return path.join(path.dirname(stateFile), 'pack-auto-update', `${safePackSlug(packName)}.stdout`);
}

/**
 * Resolve a pack-bound sibling JSON status file without cross-pack attribution.
 * Never resolves the workspace-shared `<ws>/logs/auto-update.json` (even via a saved
 * `logs/auto-update.log` path) unless `allowWorkspaceFallback` is explicitly true
 * (single auto_update pack and not shared with another pack).
 */
export function resolvePackAutoUpdateStatusFile(
  workspaceRoot: string,
  savedLog?: string | null,
  options: { allowWorkspaceFallback?: boolean; sharedWithOtherPack?: boolean } = {},
): string | null {
  const sharedStatus = path.resolve(workspaceRoot, 'logs', 'auto-update.json');
  if (typeof savedLog === 'string' && savedLog.endsWith('.log')) {
    const candidate = path.resolve(savedLog.replace(/\.log$/, '.json'));
    if (options.sharedWithOtherPack) return null;
    if (candidate !== sharedStatus || options.allowWorkspaceFallback) return candidate;
    return null;
  }
  return options.allowWorkspaceFallback ? sharedStatus : null;
}

export function readPackAutoUpdateJson<T>(
  filePath: string,
  onInvalid?: (message: string) => void,
): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch (err) {
    onInvalid?.((err as Error).message);
    return null;
  }
}

/** The home of a member's own machine (ADR-084), beside any other node or gateway there. */
export const MEMBER_NODE_HOME = '.farmslot-member';
