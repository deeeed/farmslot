// onboarding/pack-update.ts: bring an installed pack to the tip it follows, for `farmslot update`.
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { AddProgress } from './add.js';
import { writeInstalledBase } from './pack-files.js';
import { assertSameName, stageInstalled } from './pack-operation.js';
import { installStagedPack, nextOrigin, openStaging } from './pack-stage.js';
import { applyPackUpdate, type PackUpdate, preparePackUpdate } from './pack-sync.js';
import { childStdio } from './slot-install.js';
import { type PackState, type Workspace, type WorkspaceState, writeState } from './workspace.js';

/** The content is what is installed, but maybe under a newer commit, or never recorded. */
function recordCurrentVersion(
  { staged, pack, upstream, projects }: PackUpdate,
  installed: PackState,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
): WorkspaceState {
  installStagedPack(staged, ws, progress.info);
  writeInstalledBase(ws, pack.name, upstream, projects);
  const entry = { ...installed, source: staged.source, ...nextOrigin(installed, staged, true) };
  const next = { ...state, packs: { ...state.packs, [pack.name]: entry } };
  writeState(ws, next);
  return next;
}

/**
 * Bring one installed pack to the tip it follows, refusing on conflicts. The caller holds the
 * workspace lock (`farmslot update`).
 */
export function updateInstalledPack(
  name: string,
  ws: Workspace,
  state: WorkspaceState,
  progress: AddProgress,
): { state: WorkspaceState; changed: boolean } {
  const installed = state.packs[name];
  if (installed.origin?.kind === 'archive') {
    progress.info(`pack ${name} was installed from an archive: import a newer one to update it`);
    return { state, changed: false };
  }
  const staging = openStaging();
  try {
    const stdio = childStdio(progress);
    const staged = stageInstalled(name, installed, undefined, ws, staging, stdio, progress.info);
    const update = preparePackUpdate(staged, ws, state, progress);
    assertSameName(update, name, ws);
    // The same content still has work to do when a project directory is gone.
    const missing = installed.projects.some(
      (project) => update.resolutions.has(project) && !existsSync(join(ws.projectsDir, project)),
    );
    if (update.hash === installed.hash && !missing) {
      progress.info(`pack ${name} unchanged`);
      return {
        state: recordCurrentVersion(update, installed, ws, state, progress),
        changed: false,
      };
    }
    const next = applyPackUpdate(update, ws, state, progress);
    progress.step({
      label: `pack ${name} re-synced (project defs re-registered)`,
      detail: `slot/repo additions need: farmslot project add ${staged.source}`,
    });
    return { state: next, changed: true };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
