// onboarding/pack-import-blockers.ts: what stops an import before the operator is asked anything.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { isGitPackSource, resolvePackCheckoutDir } from '@farmslot/protocol/node/farmslot-home';
import { sourceBoundProjects } from '@farmslot/slot-config';

import { projectName } from './pack.js';
import type { PackImportRequest } from './pack-operation.js';
import { packSourceUrl, recordedPackSource, withoutUrlCredentials } from './pack-source.js';
import type { PackUpdate } from './pack-sync.js';
import type { Workspace, WorkspaceState } from './workspace.js';

/** What makes an import impossible whatever the operator accepts. */
export function importBlockers(
  request: PackImportRequest,
  { staged, pack, projects }: PackUpdate,
  ws: Workspace,
  state: WorkspaceState,
): { blockers: string[]; claimable: string[] } {
  const blockers: string[] = [];
  const claimable: string[] = [];
  const previous = state.packs[pack.name];
  const sameSource = () => {
    if (!previous) return true;
    if (!isGitPackSource(staged.source)) return previous.source === staged.source;
    return (
      isGitPackSource(previous.source) &&
      packSourceUrl(recordedPackSource(previous.source)) === staged.origin.sourceUrl
    );
  };
  if (!sameSource())
    blockers.push(
      `pack '${pack.name}' is already installed from ${withoutUrlCredentials(previous.source)}`,
    );
  // Two packs in one clone would run each other's hooks under each other's choices.
  const tenant = Object.entries(state.packs).find(
    ([name, entry]) =>
      name !== pack.name && resolvePackCheckoutDir(ws.root, entry.source) === staged.checkout,
  )?.[0];
  if (tenant)
    blockers.push(
      `this source is installed as pack '${tenant}' and now calls itself '${pack.name}'; remove '${tenant}' first`,
    );
  const bound = sourceBoundProjects();
  for (const proj of projects) {
    const name = projectName(proj);
    const owner = Object.entries(state.packs).find(([, entry]) =>
      entry.projects.includes(name),
    )?.[0];
    if (bound.has(name))
      blockers.push(`project '${name}' follows a declared source (farmslot sources)`);
    else if (owner && owner !== pack.name)
      blockers.push(`project '${name}' belongs to pack '${owner}'`);
    else if (!owner && request.claim !== name && existsSync(join(ws.projectsDir, name))) {
      claimable.push(name);
      blockers.push(
        `projects/${name} exists and no pack owns it; let this pack claim it, or move it aside`,
      );
    }
  }
  if (request.claim && !existsSync(join(ws.projectsDir, request.claim, 'project.json')))
    blockers.push(`projects/${request.claim} does not exist, so there is nothing to claim`);
  return { blockers, claimable };
}
