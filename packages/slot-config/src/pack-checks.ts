// pack-checks.ts: what the last update check of each installed pack found, read by the CLI and the
// gateway. Only files: nothing here asks a remote.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  isRecord,
  type PackCheck,
  type PackCheckState,
  type PackOrigin,
  type PackPreferences,
  type ProjectSourceStatus,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

export const packChecksFile = (): string =>
  path.join(farmslotHome(), 'state', 'pack-update-checks.json');

export function readPackChecks(): Record<string, PackCheck> {
  const file = packChecksFile();
  if (!existsSync(file)) return {};
  const stored: unknown = JSON.parse(readFileSync(file, 'utf-8'));
  return isRecord(stored) && isRecord(stored.packs)
    ? (stored.packs as Record<string, PackCheck>)
    : {};
}

/**
 * Compare the last answer with what is installed now, not with what was installed when it was
 * asked: an update applied since then clears the badge without another request.
 */
export function packCheckState(
  origin: PackOrigin | undefined,
  { remoteShas, lastCheckedAt }: Pick<PackCheck, 'remoteShas' | 'lastCheckedAt'>,
): PackCheckState {
  // An answer older than the fetch that was installed says nothing about what came after it.
  if (lastCheckedAt && origin?.installedAt && lastCheckedAt < origin.installedAt) return 'current';
  if (!origin?.installedSha || !remoteShas['.']) return 'unknown';
  const installed = [{ path: '.', sha: origin.installedSha }, ...(origin.submodules ?? [])];
  if (installed.some(({ path, sha }) => remoteShas[path] !== undefined && remoteShas[path] !== sha))
    return 'update-available';
  return installed.every(({ path }) => remoteShas[path] !== undefined) ? 'current' : 'unknown';
}

/** Projects ADR-069 sources supply. Their updates belong to `farmslot sources sync`. */
export function sourceBoundProjects(): Set<string> {
  const file = currentFarmPaths('gateway').configFiles.sources;
  if (!existsSync(file)) return new Set();
  const config: unknown = JSON.parse(readFileSync(file, 'utf-8'));
  return new Set(isRecord(config) && isRecord(config.packs) ? Object.keys(config.packs) : []);
}

/** What `state.json` records about one installed pack, as far as its version goes. */
export interface InstalledPackRecord {
  projects: string[];
  origin?: PackOrigin;
  preferences?: PackPreferences;
}

/**
 * Version and update status of every project of a farm, or of one. `originOf` lets the CLI answer
 * for an install older than recorded origins; without it the state stored with the check counts.
 */
export function projectSourceStatuses(
  projectsDir: string,
  packs: Readonly<Record<string, InstalledPackRecord>>,
  options: { project?: string; originOf?: (pack: string) => PackOrigin | undefined } = {},
): ProjectSourceStatus[] {
  const installed = Object.entries(packs);
  const bound = sourceBoundProjects();
  const checks = readPackChecks();
  const placed = existsSync(projectsDir)
    ? readdirSync(projectsDir).filter((name) =>
        existsSync(path.join(projectsDir, name, 'project.json')),
      )
    : [];
  const names = [...placed, ...installed.flatMap(([, pack]) => pack.projects), ...bound];
  return [...new Set(names)]
    .filter((name) => options.project === undefined || name === options.project)
    .sort()
    .map((project): ProjectSourceStatus => {
      if (bound.has(project)) return { project, kind: 'source-bound' };
      const [name, pack] = installed.find(([, entry]) => entry.projects.includes(project)) ?? [];
      if (name === undefined || !pack) return { project, kind: 'unmanaged' };
      const origin = pack.origin ?? options.originOf?.(name);
      const check = checks[name];
      return {
        project,
        kind: 'installed',
        pack: name,
        ...(origin ? { origin } : {}),
        ...(check
          ? { check: { ...check, state: origin ? packCheckState(origin, check) : check.state } }
          : {}),
        ...(pack.preferences ? { preferences: pack.preferences } : {}),
      };
    });
}
