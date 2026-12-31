// installed-packs.ts: the packs this farm installed, from the workspace's state.json.
import * as fs from 'node:fs';
import path from 'node:path';

import type { ProjectSourceStatus } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  farmslotHome,
  readPackAutoUpdateJson,
  resolvePackCheckoutDir,
} from '@farmslot/protocol/node/farmslot-home';
import {
  farmslotRoot,
  type InstalledPackRecord,
  projectSourceStatuses,
  readWorkspaceState,
  resolveWorkspaceRoot,
  WORKSPACE_STATE_FILE,
} from '@farmslot/slot-config';

export interface InstalledPack extends InstalledPackRecord {
  source: string;
}

/** The install.sh workspace around this checkout, else FARMSLOT_HOME once it holds packs. */
export function installedWorkspace(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = resolveWorkspaceRoot(env, farmslotRoot());
  const home = farmslotHome(env);
  return root ?? (fs.existsSync(path.join(home, WORKSPACE_STATE_FILE)) ? home : null);
}

export function installedPacks(): Record<string, InstalledPack> {
  const workspace = installedWorkspace();
  if (!workspace) return {};
  type State = { schema_version: number; packs?: Record<string, InstalledPack> };
  return readWorkspaceState<State>(workspace)?.packs ?? {};
}

/** The `hooks.auto_update` command an installed pack declares now. */
export function autoUpdateCommand(packDir: string, name: string): string | undefined {
  const manifest = readPackAutoUpdateJson<{ name?: unknown; hooks?: { auto_update?: unknown } }>(
    path.join(packDir, 'pack.json'),
    (message) => console.warn(`[installed-packs] invalid pack.json (${name}): ${message}`),
  );
  // A clone that now calls itself something else is not the pack the operator's choice was about.
  if (typeof manifest?.name === 'string' && manifest.name !== name) return undefined;
  const command = manifest?.hooks?.auto_update;
  return typeof command === 'string' && command.trim() ? command.trim() : undefined;
}

export function projectSources(): ProjectSourceStatus[] {
  const packs = installedPacks();
  const workspace = installedWorkspace();
  const declares = new Map(
    Object.entries(packs).map(([name, { source }]) => [
      name,
      workspace !== null &&
        autoUpdateCommand(resolvePackCheckoutDir(workspace, source), name) !== undefined,
    ]),
  );
  return projectSourceStatuses(currentFarmPaths('gateway').projects, packs).map((status) =>
    status.pack === undefined
      ? status
      : { ...status, autoUpdateHook: declares.get(status.pack) ?? false },
  );
}
