import { type FarmLayout } from '@farmslot/protocol/node/farm-layout';
import { currentFarmPaths, type NodeFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { farmslotRoot } from '../repo-root.js';

export function currentPoolDir(): string {
  return currentFarmPaths('gateway').pool;
}

export function currentProjectsDir(): string {
  return currentFarmPaths('gateway').projects;
}

export function currentFarmLayout(): FarmLayout {
  return { farmslotRoot: farmslotRoot(), projectsDir: currentProjectsDir() };
}

export const PROJECT_CONFIG_NOT_FOUND_PREFIX = 'Project config not found:';

export function isMissingProjectConfigError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith(PROJECT_CONFIG_NOT_FOUND_PREFIX);
}

let nodeFarmPathsLookup: (machine: string) => NodeFarmPaths | undefined = () => undefined;

export function setNodeFarmPathsLookup(lookup: typeof nodeFarmPathsLookup): void {
  nodeFarmPathsLookup = lookup;
}

export function reportedFarmPaths(machine: string): NodeFarmPaths | undefined {
  return nodeFarmPathsLookup(machine);
}

export function resolveRemoteRepo(repo: string, osType: string, sshUser: string): string {
  if (repo.startsWith('/')) return repo;
  if (repo.startsWith('~')) {
    const homeDir = osType === 'darwin' ? `/Users/${sshUser}` : `/home/${sshUser}`;
    return repo.replace(/^~/, literalReplacement(homeDir));
  }
  return repo;
}
