// apps.ts: turn a project's allowed apps into what this Mac will actually let the driver open.
import { realpath } from 'node:fs/promises';
import path from 'node:path';

import type { ComputerUseApp } from '@farmslot/protocol';

import { run } from './host.js';

const SLOT_REPO = '{{repo}}/';

export interface ResolvedApps {
  bundleIds: string[];
  executables: string[];
  /** The slot's own build of a bundle id: launching any other copy proves the wrong code. */
  builds: Map<string, string>;
}

export function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function resolveBuild(executable: string, slotRepo: string) {
  if (!executable.startsWith(SLOT_REPO))
    throw new Error(`"${executable}" is not a path in the slot checkout`);
  const file = await realpath(path.join(slotRepo, executable.slice(SLOT_REPO.length))).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`${executable} does not exist in this slot; build the app first`);
    },
  );
  if (!isInside(slotRepo, file)) throw new Error(`${executable} leads outside the slot checkout`);
  const bundle = path.resolve(file, '../../..');
  await run('/usr/bin/codesign', ['--verify', bundle]);
  const id = await run('/usr/bin/plutil', [
    '-extract',
    'CFBundleIdentifier',
    'raw',
    path.join(bundle, 'Contents/Info.plist'),
  ]);
  return { file, bundleId: id.trim() };
}

export async function resolveApps(
  apps: readonly ComputerUseApp[],
  slotRepo: string,
): Promise<ResolvedApps> {
  const resolved: ResolvedApps = { bundleIds: [], executables: [], builds: new Map() };
  for (const app of apps) {
    if (app.bundleId !== undefined) {
      resolved.bundleIds.push(app.bundleId);
      continue;
    }
    const build = await resolveBuild(app.executable, slotRepo);
    resolved.executables.push(build.file);
    resolved.builds.set(build.bundleId, build.file);
  }
  return resolved;
}
